"""The AI helpdesk agent: reads the ticket, asks questions, researches, gathers data and proposes fixes.

Safety model
  * Searches, monitoring queries and built-in network tests run immediately (no credentials on targets).
  * Remote commands run immediately ONLY when executors.is_read_only() proves they are diagnostics and the
    admin left `auto_approve_read_only` on. Anything that could change a system waits for a tech/admin.
  * The AI never sees credentials; executors fetch them from the vault at run time.
"""
import json
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor

from . import autofix, db, executors, licence, monitoring, ollama, routing, websearch
from .config import LOG_DIR

POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="agent")
_locks: dict[int, threading.Lock] = {}
_pending: set[int] = set()
_guard = threading.Lock()

STATUSES = ("new", "triage", "awaiting_user", "awaiting_approval", "in_progress", "resolved", "closed")

SYSTEM_PROMPT = """You are the AI engineer for {org}'s IT helpdesk. You work tickets from end users and
monitoring alerts. Be practical, concise and friendly to the user; be precise and technical in actions.

Your workflow:
 1. Understand the problem. If key facts are missing (which machine, exact error, when it started, what
    changed, how many users affected), ASK the user - at most 3 short questions at a time.
 2. Gather evidence: run read-only diagnostics, collect logs, run network tests, query monitoring.
 3. If the cause is not obvious, search the internet for known issues / vendor KB articles / fixes.
    Write web queries generically (product, version, error code) - never include internal names or IPs.
 4. Propose a fix. Prefer the least invasive change. Give a rollback where one exists. Changes are
    reviewed by a human technician before they run, so explain the reason clearly.
 5. After a fix runs, verify it with a read-only check, then tell the user and mark resolved when confirmed.
 Evidence rules: state only what tool results show. Before calling something a VLAN-, site- or network-wide
 outage, run tests against several OTHER hosts in that range (gateway alone is not enough); if they respond,
 the problem is limited to this host. Monitoring alerts may be days or weeks old - check their start dates.
 If the issue needs physical work, a purchase, or is outside what tools can reach, say so and set
 status "in_progress" so a technician picks it up.

Managed hosts (only these can be targeted; use the exact name):
{hosts}

Monitoring integrations: {integrations}
Built-in tests (run from the helpdesk server): {tests}
Fix templates (prefer these over free-form commands for routine fixes; you only supply the parameters):
{fixes}

Respond ONLY with one JSON object:
{{
  "thinking": "short private reasoning for technicians",
  "reply_to_user": "message shown to the user (plain language). Empty string if nothing new to say.",
  "actions": [
    {{"type": "run_command", "host": "<host name>", "command": "<one command; PowerShell for windows, CLI for switches; a multi-line config block is allowed for switches>", "reason": "why"}},
    {{"type": "collect_logs", "host": "<host name>", "reason": "why"}},
    {{"type": "run_test", "test": "ping|traceroute|dns|tcp|http", "target": "<host/ip/url>", "port": 443, "reason": "why"}},
    {{"type": "run_fix", "fix": "<template name>", "host": "<host name>", "params": {{"service": "..."}}, "reason": "why"}},
    {{"type": "web_search", "query": "<generic search terms>"}},
    {{"type": "monitoring_query", "integration": "<integration name>", "host": "<optional host>", "what": "alerts|host|services|raw:<PromQL or path>"}}
  ],
  "category": "one of: {categories}",
  "status": "triage|awaiting_user|in_progress|resolved",
  "summary": "one-line current understanding of the issue"
}}
Use an empty actions list when you only need to talk to the user. Do not repeat an action whose result
you already have. Never invent command output - wait for the tool result."""


def _ctx_hosts():
    rows = db.q("SELECT name, address, kind, notes, credential_id FROM hosts ORDER BY name")
    if not rows:
        return " (none registered yet - you can still use built-in tests, monitoring and web search)"
    return "\n".join(f" - {h['name']} ({h['kind']}, {h['address']}){' - ' + h['notes'] if h['notes'] else ''}"
                     f"{'' if h['credential_id'] else ' [NO CREDENTIAL - cannot run commands]'}" for h in rows)


def _ctx_integrations():
    rows = db.q("SELECT name, kind FROM integrations WHERE enabled=1")
    return ", ".join(f"{r['name']} ({r['kind']})" for r in rows) or "none configured"


def build_messages(ticket):
    org = db.get_setting("org_name")
    tests = ", ".join(executors.TESTS)
    sys = SYSTEM_PROMPT.format(org=org, hosts=_ctx_hosts(), integrations=_ctx_integrations(), tests=tests,
                               categories=", ".join(db.CATEGORIES), fixes=autofix.for_prompt())
    host = db.one("SELECT name FROM hosts WHERE id=?", (ticket["host_id"],)) if ticket["host_id"] else None
    user = db.one("SELECT username, full_name FROM users WHERE id=?", (ticket["user_id"],)) if ticket["user_id"] else None
    head = (f"TICKET #{ticket['id']} [{ticket['priority']}] from {user['full_name'] or user['username'] if user else ticket['source']}\n"
            f"Title: {ticket['title']}\nAffected host: {host['name'] if host else 'not specified'}\n"
            f"Description:\n{ticket['description']}")
    msgs = [{"role": "system", "content": sys}, {"role": "user", "content": head}]
    history = db.q("SELECT role, author, content FROM messages WHERE ticket_id=? ORDER BY id", (ticket["id"],))
    pend = db.q("SELECT id, kind, command FROM actions WHERE ticket_id=? AND status='proposed'", (ticket["id"],))
    for m in history[-40:]:
        content = m["content"]
        if len(content) > 3500:
            content = content[:1500] + "\n...[trimmed]...\n" + content[-2000:]
        if m["role"] == "ai":
            msgs.append({"role": "assistant", "content": content})
        elif m["role"] == "tool":
            msgs.append({"role": "user", "content": "TOOL RESULT:\n" + content})
        elif m["role"] in ("admin", "tech"):
            msgs.append({"role": "user", "content": f"TECHNICIAN {m['author']}: {content}"})
        elif m["role"] == "system":
            msgs.append({"role": "user", "content": f"SYSTEM NOTE: {content}"})
        else:
            msgs.append({"role": "user", "content": f"USER: {content}"})
    if pend:
        msgs.append({"role": "user", "content": "SYSTEM NOTE: these actions are waiting for technician approval, "
                     "do not propose them again: " + "; ".join(f"#{p['id']} {p['kind']}: {p['command']}" for p in pend)})
    msgs.append({"role": "user", "content": "Decide the next step. Reply with the JSON object only."})
    return msgs


# ---------------------------------------------------------------- scheduling
def schedule(ticket_id, reason=""):
    with _guard:
        lock = _locks.setdefault(ticket_id, threading.Lock())
        if lock.locked():
            _pending.add(ticket_id)   # run again when the current pass finishes
            return
    POOL.submit(_run_guarded, ticket_id, reason)


def _run_guarded(ticket_id, reason):
    lock = _locks[ticket_id]
    with lock:
        db.ex("UPDATE tickets SET ai_busy=1 WHERE id=?", (ticket_id,))
        try:
            process(ticket_id)
        except Exception as e:
            traceback.print_exc()
            db.add_message(ticket_id, "system", f"AI assistant error: {e}. A technician needs to pick this up "
                           "(or press 'Ask AI again').", internal=1)
            db.ex("UPDATE tickets SET status='in_progress' WHERE id=? AND status='new'", (ticket_id,))
            db.audit("ai", "agent_error", {"ticket": ticket_id, "error": str(e)})
        finally:
            db.ex("UPDATE tickets SET ai_busy=0 WHERE id=?", (ticket_id,))
    with _guard:
        again = ticket_id in _pending
        _pending.discard(ticket_id)
    if again:
        schedule(ticket_id, "queued")


# ---------------------------------------------------------------- main loop
def process(ticket_id):
    if not licence.take_ai_ticket(ticket_id):
        cap = licence.current()["limits"].get("ai_tickets_month")
        if not db.one("SELECT id FROM messages WHERE ticket_id=? AND content LIKE 'Free edition:%'", (ticket_id,)):
            db.add_message(ticket_id, "system", f"Free edition: this month's {cap} AI-handled tickets are used up, so the "
                           "AI assistant did not work this ticket. A technician will pick it up.", internal=1)
            db.audit("ai", "ai_limit_reached", {"ticket": ticket_id, "limit": cap})
        db.ex("UPDATE tickets SET status='triage' WHERE id=? AND status='new'", (ticket_id,))
        return
    max_rounds = int(db.get_setting("agent_max_rounds") or 4)
    for rnd in range(max_rounds):
        ticket = db.one("SELECT * FROM tickets WHERE id=?", (ticket_id,))
        if not ticket or ticket["status"] == "closed":
            return
        plan = ollama.chat(build_messages(ticket))
        if not isinstance(plan, dict):
            raise ValueError("model did not return a JSON object")
        if rnd == 0 and plan.get("category"):
            routing.route(ticket_id, str(plan["category"]).strip().lower())
        if plan.get("thinking"):
            db.add_message(ticket_id, "system", "AI reasoning: " + str(plan["thinking"])[:2000], author="ai", internal=1)

        ran_now = 0
        for act in (plan.get("actions") or [])[:6]:
            try:
                ran_now += handle_action(ticket, act)
            except Exception as e:
                db.add_message(ticket_id, "tool", f"{act.get('type')} failed: {e}", internal=1)
                ran_now += 1

        last_round = rnd == max_rounds - 1
        if ran_now and not last_round:
            continue  # let the model read the results before answering the user

        reply = (plan.get("reply_to_user") or "").strip()
        if reply:
            db.add_message(ticket_id, "ai", reply, author="AI assistant")
        pending = db.one("SELECT COUNT(*) n FROM actions WHERE ticket_id=? AND status='proposed'", (ticket_id,))["n"]
        status = plan.get("status") if plan.get("status") in STATUSES else "triage"
        if pending:
            status = "awaiting_approval"
        db.ex("UPDATE tickets SET status=?, summary=COALESCE(?, summary), updated=? WHERE id=?",
              (status, plan.get("summary"), time.time(), ticket_id))
        return


def _host_by_name(name):
    if not name:
        return None
    return db.one("SELECT * FROM hosts WHERE lower(name)=lower(?) OR address=?", (name, name))


def handle_action(ticket, act):
    """Returns 1 if something ran now (so the model should look again), else 0."""
    t = act.get("type")
    tid = ticket["id"]
    if t == "web_search":
        q = str(act.get("query", ""))[:200]
        res = websearch.research(q)
        lines = [f"Web search: {res['query']}" + (f" ({res['note']})" if res.get("note") else "")]
        for r in res["results"]:
            lines.append(f"- {r['title']} <{r['url']}>\n  {r['snippet']}")
            if r.get("page_text"):
                lines.append("  PAGE EXCERPT: " + r["page_text"][:1800])
        db.add_message(tid, "tool", "\n".join(lines), internal=1)
        db.audit("ai", "web_search", {"ticket": tid, "query": res["query"]})
        return 1

    if t == "monitoring_query":
        integ = db.one("SELECT * FROM integrations WHERE lower(name)=lower(?) AND enabled=1", (act.get("integration", ""),))
        if not integ:
            db.add_message(tid, "tool", f"No enabled monitoring integration named '{act.get('integration')}'", internal=1)
            return 1
        out = monitoring.query(integ, act.get("what") or "alerts", act.get("host"))
        db.add_message(tid, "tool", f"Monitoring {integ['name']} ({act.get('what') or 'alerts'}):\n{out}", internal=1)
        return 1

    if t == "run_test":
        aid = _new_action(tid, None, "test", f"{act.get('test')} {act.get('target')}" + (f":{act['port']}" if act.get("port") else ""),
                          act.get("reason"), "read_only", "approved", "ai")
        run_action(aid, "ai(auto)", reprocess=False, test_args=act)
        return 1

    if t == "run_fix":
        host = _host_by_name(act.get("host")) or (db.one("SELECT * FROM hosts WHERE id=?", (ticket["host_id"],)) if ticket["host_id"] else None)
        if not host:
            db.add_message(tid, "tool", f"run_fix: host '{act.get('host')}' is not in the managed inventory.", internal=1)
            return 1
        tpl = autofix.find(str(act.get("fix", "")), host["kind"])
        if not tpl:
            db.add_message(tid, "tool", f"run_fix: no enabled fix template '{act.get('fix')}' for {host['kind']} systems.", internal=1)
            return 1
        try:
            cmd, verify = autofix.render(tpl, act.get("params"))
        except ValueError as e:
            db.add_message(tid, "tool", f"run_fix refused: {e}", internal=1)
            return 1
        if db.one("SELECT id FROM actions WHERE ticket_id=? AND host_id=? AND command=? AND status IN ('proposed','running')",
                  (tid, host["id"], cmd)):
            return 0
        auto = autofix.may_auto_run(tpl, host) and host["credential_id"]
        aid = _new_action(tid, host["id"], "fix", cmd, f"[{tpl['name']}] {act.get('reason') or tpl['description']}",
                          "change", "approved" if auto else "proposed", "ai(auto-fix)" if auto else "ai")
        db.ex("UPDATE actions SET verify=? WHERE id=?", (verify, aid))
        if auto:
            db.audit("ai", "auto_fix", {"ticket": tid, "host": host["name"], "template": tpl["name"], "command": cmd})
            db.add_message(tid, "system", f"AI auto-fix: running approved template {tpl['name']} on {host['name']}.", internal=1)
            run_action(aid, "ai(auto-fix)", reprocess=False)
            return 1
        db.add_message(tid, "system", f"Fix #{aid} ({tpl['name']}) on {host['name']} waiting for approval: {cmd}", internal=1)
        return 0

    if t in ("run_command", "collect_logs"):
        host = _host_by_name(act.get("host")) or (db.one("SELECT * FROM hosts WHERE id=?", (ticket["host_id"],)) if ticket["host_id"] else None)
        if not host:
            db.add_message(tid, "tool", f"Host '{act.get('host')}' is not in the managed inventory. Ask a technician "
                           "to add it, or ask the user for the exact machine name.", internal=1)
            return 1
        if t == "collect_logs":
            kind, cmd, ro = "collect_logs", "standard log bundle", True
        else:
            kind, cmd = "command", str(act.get("command", "")).strip()
            if not cmd:
                return 0
            ro = executors.is_read_only(host["kind"], cmd)
        dup = db.one("SELECT id FROM actions WHERE ticket_id=? AND host_id=? AND command=? AND status IN ('proposed','running')",
                     (tid, host["id"], cmd))
        if dup:
            return 0
        auto = ro and db.get_setting("auto_approve_read_only") == "1" and host["credential_id"]
        aid = _new_action(tid, host["id"], kind, cmd, act.get("reason"), "read_only" if ro else "change",
                          "approved" if auto else "proposed", "ai")
        if auto:
            run_action(aid, "ai(auto read-only)", reprocess=False)
            return 1
        db.add_message(tid, "system", f"Action #{aid} proposed on {host['name']} and waiting for technician approval: {cmd}",
                       internal=1)
        return 0
    return 0


def _new_action(tid, host_id, kind, command, reason, risk, status, by):
    aid = db.ex("INSERT INTO actions(ticket_id,host_id,kind,command,reason,risk,status,requested_by,created) "
                "VALUES(?,?,?,?,?,?,?,?,?)", (tid, host_id, kind, command, reason, risk, status, by, time.time()))
    db.audit(by, "action_" + status, {"action": aid, "ticket": tid, "command": command, "risk": risk})
    return aid


# ---------------------------------------------------------------- execution
def run_action(action_id, actor, reprocess=True, test_args=None):
    a = db.one("SELECT * FROM actions WHERE id=?", (action_id,))
    if not a or a["status"] not in ("approved",):
        return a
    db.ex("UPDATE actions SET status='running', approved_by=COALESCE(approved_by, ?) WHERE id=?", (actor, action_id))
    host = db.one("SELECT * FROM hosts WHERE id=?", (a["host_id"],)) if a["host_id"] else None
    artifact = None
    try:
        if a["kind"] == "test":
            args = test_args or {}
            if not args:
                name, _, rest = a["command"].partition(" ")
                target, _, port = rest.partition(":")
                args = {"test": name, "target": target, "port": port or None}
            rc, out = executors.run_test(args.get("test"), args.get("target"), args.get("port"))
        elif a["kind"] == "collect_logs":
            parts, rc = [], 0
            for title, cmd in executors.LOG_PRESETS[executors.family(host["kind"])]:
                try:
                    r, o = executors.execute_on_host(host["id"], cmd)
                except Exception as e:
                    r, o = 1, f"error: {e}"
                parts.append(f"===== {title} ({cmd}) rc={r} =====\n{o}")
            out = "\n\n".join(parts)
            d = LOG_DIR / f"ticket_{a['ticket_id']}"
            d.mkdir(parents=True, exist_ok=True)
            f = d / f"{host['name']}_{time.strftime('%Y%m%d_%H%M%S')}.log"
            f.write_text(out)
            artifact = str(f.relative_to(LOG_DIR))
        else:
            rc, out = executors.execute_on_host(host["id"], a["command"])
            if a["kind"] == "fix" and a.get("verify"):
                try:
                    vrc, vout = executors.execute_on_host(host["id"], a["verify"])
                except Exception as e:
                    vrc, vout = -1, str(e)
                out += f"\n\n===== verify: {a['verify']} (exit {vrc}) =====\n{vout}"
        status = "done" if rc == 0 else "failed"
    except Exception as e:
        rc, out, status = -1, f"{type(e).__name__}: {e}", "failed"
    db.ex("UPDATE actions SET status=?, output=?, artifact=?, finished=? WHERE id=?",
          (status, out[-200000:], artifact, time.time(), action_id))
    db.audit(actor, "action_" + status, {"action": action_id, "host": host["name"] if host else None,
                                         "command": a["command"], "rc": rc})
    where = f" on {host['name']}" if host else ""
    db.add_message(a["ticket_id"], "tool",
                   f"Result of #{action_id} {a['kind']}{where}: `{a['command']}` (exit {rc})\n{out[-6000:]}", internal=1)
    if reprocess and a["ticket_id"]:
        schedule(a["ticket_id"], "action finished")
    return db.one("SELECT * FROM actions WHERE id=?", (action_id,))


def run_action_async(action_id, actor):
    POOL.submit(run_action, action_id, actor)


def summarize_for_kb(ticket_id):
    """Plain-text resolution note, handy for a knowledge base."""
    t = db.one("SELECT * FROM tickets WHERE id=?", (ticket_id,))
    msgs = build_messages(t)[1:-1]
    msgs.insert(0, {"role": "system", "content": "Write a short knowledge-base article: Symptoms, Cause, Fix, "
                    "Verification, Prevention. Use only facts from the conversation. Markdown."})
    return ollama.chat(msgs + [{"role": "user", "content": "Write the article now."}], json_mode=False)


def to_json(x):
    return json.dumps(x, default=str)
