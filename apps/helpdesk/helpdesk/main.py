"""HTTP API + static UI. Run with:  python -m helpdesk  (see run.sh)."""
import json
import os
import re
import secrets
import time
from typing import Optional

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import agent, autofix, db, executors, licence, mail, monitoring, ollama, routing, sso, websearch
from .config import INITIAL_ADMIN_FILE, LOG_DIR, SECURE_COOKIES, SESSION_HOURS, STATIC_DIR
from .security import (PERMISSIONS, bootstrap_admin, can_see_ticket, create_session, current_user, encrypt,
                       has, hash_password, is_staff, need, password_problem, role_names, seed_roles,
                       ticket_scope_sql, verify_password)

app = FastAPI(title="AI Helpdesk", docs_url="/api/docs", redoc_url=None)
LOCAL_PORT = int(os.environ.get("HELPDESK_LOCAL_PORT", "0") or 0)


_started = False


@app.on_event("startup")
def _startup():
    global _started
    if _started:      # both listeners (main + local webhook) share this app; do the work once
        return
    _started = True
    db.init()
    seed_roles()
    autofix.seed()
    licence.install_id()
    # AI work cut off by a restart: clear the flag and give open tickets back to the AI.
    for t in db.q("SELECT id, status FROM tickets WHERE ai_busy=1 OR status='new'"):
        db.ex("UPDATE tickets SET ai_busy=0 WHERE id=?", (t["id"],))
        if t["status"] not in ("resolved", "closed"):
            agent.schedule(t["id"], "resumed after restart")
    mail.start()
    f = bootstrap_admin()
    if f:
        print(f"\n*** First run: initial admin credentials written to {f} (mode 600) ***\n", flush=True)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    # The loopback listener exists only so monitoring on this same server can post alerts without TLS.
    server = request.scope.get("server") or ("", 0)
    if LOCAL_PORT and server[1] == LOCAL_PORT and not request.url.path.startswith("/api/webhooks/"):
        return JSONResponse({"detail": "Only webhooks are served on this port"}, status_code=404)
    resp = await call_next(request)
    if request.url.path == "/" or request.url.path.startswith("/static/"):
        resp.headers["Cache-Control"] = "no-cache"   # browsers revalidate, so upgrades show up at once
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["X-Frame-Options"] = "DENY"
    resp.headers["Referrer-Policy"] = "same-origin"
    resp.headers["Content-Security-Policy"] = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'"
    return resp


# ------------------------------------------------------------------ auth
class Login(BaseModel):
    username: str
    password: str


_fails: dict[str, list[float]] = {}


@app.post("/api/login")
def login(body: Login, request: Request, response: Response):
    ip = request.client.host if request.client else "?"
    recent = [t for t in _fails.get(ip, []) if t > time.time() - 300]
    if len(recent) >= 8:
        raise HTTPException(429, "Too many attempts, wait 5 minutes")
    u = db.one("SELECT * FROM users WHERE username=? AND disabled=0", (body.username.strip(),))
    ok = bool(u) and (u.get("auth_source") or "local") == "local" and verify_password(body.password, u["password_hash"])
    if not ok and sso.config()["ldap"]:
        try:
            u = sso.ldap_login(body.username.strip(), body.password)
            ok = bool(u)
        except licence.LimitReached:
            raise
        except Exception as e:
            db.audit(body.username, "ldap_error", str(e)[:300])
    if not ok:
        _fails[ip] = recent + [time.time()]
        db.audit(body.username, "login_failed", ip)
        raise HTTPException(401, "Wrong username or password")
    token = create_session(u["id"])
    response.set_cookie("hd_session", token, httponly=True, samesite="strict", secure=SECURE_COOKIES,
                        max_age=SESSION_HOURS * 3600)
    db.audit(u["username"], "login", ip)
    return {"ok": True, "must_change": bool(u["must_change"]), "role": u["role"]}


@app.post("/api/logout")
def logout(request: Request, response: Response):
    db.ex("DELETE FROM sessions WHERE token=?", (request.cookies.get("hd_session", ""),))
    response.delete_cookie("hd_session")
    return {"ok": True}


@app.get("/api/me")
def me(user=Depends(current_user)):
    role = db.one("SELECT label FROM roles WHERE name=?", (user["role"],))
    lic = licence.current()
    return {**user, "role_label": role["label"] if role else user["role"], "org": db.get_setting("org_name"),
            "edition": {"name": lic["edition"], "features": lic["features"], "status": lic["status"]}}


class PwChange(BaseModel):
    current: str
    new: str


@app.post("/api/me/password")
def change_password(body: PwChange, user=Depends(current_user)):
    if (user.get("auth_source") or "local") != "local":
        raise HTTPException(400, "Your password is managed by your organisation's directory")
    row = db.one("SELECT password_hash FROM users WHERE id=?", (user["id"],))
    if not verify_password(body.current, row["password_hash"]):
        raise HTTPException(400, "Current password is wrong")
    if (p := password_problem(body.new)):
        raise HTTPException(400, p)
    db.ex("UPDATE users SET password_hash=?, must_change=0 WHERE id=?", (hash_password(body.new), user["id"]))
    db.audit(user["username"], "password_changed")
    if user["username"] == "hdadmin" and INITIAL_ADMIN_FILE.exists():
        INITIAL_ADMIN_FILE.unlink()
    return {"ok": True}


# ------------------------------------------------------------------ single sign-on (premium)
@app.get("/api/sso/config")
def sso_config():
    c = sso.config()
    return {"oidc": c["oidc"], "oidc_name": c["oidc_name"], "ldap": c["ldap"]}


@app.get("/api/sso/oidc/start")
def sso_start():
    try:
        return RedirectResponse(sso.oidc_start(), status_code=302)
    except Exception as e:
        return RedirectResponse("/#sso_error=" + str(e)[:150].replace(" ", "+"), status_code=302)


@app.get("/api/sso/oidc/callback")
def sso_callback(request: Request, code: str = "", state: str = "", error: str = ""):
    if error or not code:
        return RedirectResponse("/#sso_error=" + (error or "cancelled"), status_code=302)
    try:
        u = sso.oidc_callback(code, state)
    except licence.LimitReached as e:
        return RedirectResponse("/#sso_error=" + str(e)[:150].replace(" ", "+"), status_code=302)
    except Exception as e:
        db.audit("oidc", "login_failed", str(e)[:300])
        return RedirectResponse("/#sso_error=Sign-in+failed", status_code=302)
    if not u:
        return RedirectResponse("/#sso_error=Account+disabled", status_code=302)
    resp = RedirectResponse("/", status_code=302)
    resp.set_cookie("hd_session", create_session(u["id"]), httponly=True, samesite="lax", secure=SECURE_COOKIES,
                    max_age=SESSION_HOURS * 3600)
    db.audit(u["username"], "login", f"oidc {request.client.host if request.client else ''}")
    return resp


class EmailTest(BaseModel):
    send_to: str = ""


@app.post("/api/email/test")
def email_test(body: EmailTest, user=Depends(need("settings.manage"))):
    to = body.send_to.strip()
    if to and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", to):
        raise HTTPException(400, "Not an email address")
    ok, out = mail.test_connection(to)
    db.audit(user["username"], "email_test", {"ok": ok, "send_to": to})
    return {"ok": ok, "output": out}


@app.post("/api/email/poll")
def email_poll(user=Depends(need("settings.manage"))):
    if not mail.enabled():
        raise HTTPException(400, "Email intake is turned off")
    try:
        res = mail.poll()
    except Exception as e:
        return {"ok": False, "output": str(e)}
    mail.poll_now()     # also wakes the sender for any acknowledgements
    return {"ok": True, "output": "\n".join(res) or "No new email"}


@app.get("/api/email/status")
def email_status(user=Depends(need("settings.manage"))):
    def parse(v):
        if not v:
            return None
        ts, state, detail = (v.split("|", 2) + ["", ""])[:3]
        return {"at": float(ts or 0), "ok": state == "ok", "detail": detail}
    return {"poll": parse(db.get_setting("email_last_poll")), "send": parse(db.get_setting("email_last_send")),
            "waiting": db.one("SELECT COUNT(*) n FROM mail_outbox WHERE sent IS NULL AND attempts<8")["n"],
            "failed": db.q("SELECT ticket_id, error, attempts FROM mail_outbox WHERE sent IS NULL AND error IS NOT NULL "
                           "ORDER BY id DESC LIMIT 5"),
            "received_today": db.one("SELECT COUNT(*) n FROM mail_log WHERE direction='in' AND ticket_id IS NOT NULL AND created>?",
                                     (time.time() - 86400,))["n"]}


@app.post("/api/sso/ldap/test")
def sso_ldap_test(user=Depends(need("settings.manage"))):
    ok, out = sso.ldap_test()
    return {"ok": ok, "output": out}


class Availability(BaseModel):
    available: bool


@app.put("/api/me/availability")
def set_availability(body: Availability, user=Depends(need("ticket.update"))):
    db.ex("UPDATE users SET available=? WHERE id=?", (int(body.available), user["id"]))
    db.audit(user["username"], "availability", {"available": body.available})
    return {"ok": True}


# ------------------------------------------------------------------ tickets
class NewTicket(BaseModel):
    title: str
    description: str
    priority: str = "normal"
    host_id: Optional[int] = None


def _ticket_for(user, tid):
    t = db.one("SELECT * FROM tickets WHERE id=?", (tid,))
    if not t or not can_see_ticket(user, t):
        raise HTTPException(404, "Ticket not found")
    return t


@app.get("/api/tickets")
def list_tickets(status: str = "", scope: str = "", user=Depends(current_user)):
    where, args = ticket_scope_sql(user)
    sql = ("SELECT t.*, u.username, h.name host_name, a.username assignee, tm.name team_name, "
           "(SELECT COUNT(*) FROM actions x WHERE x.ticket_id=t.id AND x.status='proposed') pending "
           "FROM tickets t LEFT JOIN users u ON u.id=t.user_id LEFT JOIN hosts h ON h.id=t.host_id "
           "LEFT JOIN users a ON a.id=t.assignee_id LEFT JOIN teams tm ON tm.id=t.team_id WHERE " + where)
    if status == "open":
        sql += " AND t.status NOT IN ('resolved','closed')"
    elif status:
        sql += " AND t.status=?"
        args.append(status)
    if scope == "mine":
        sql += " AND t.assignee_id=?"
        args.append(user["id"])
    elif scope == "teams":
        ids = user["team_ids"] or [-1]
        sql += f" AND t.team_id IN ({','.join('?' * len(ids))})"
        args += ids
    elif scope == "unassigned":
        sql += " AND t.assignee_id IS NULL"
    return db.q(sql + " ORDER BY t.updated DESC LIMIT 500", args)


@app.post("/api/tickets")
def create_ticket(body: NewTicket, user=Depends(current_user)):
    if not body.title.strip() or not body.description.strip():
        raise HTTPException(400, "Title and description are required")
    now = time.time()
    tid = db.ex("INSERT INTO tickets(user_id,title,description,priority,host_id,status,created,updated) "
                "VALUES(?,?,?,?,?,'new',?,?)",
                (user["id"], body.title.strip()[:200], body.description.strip()[:20000],
                 body.priority if body.priority in ("low", "normal", "high", "critical") else "normal",
                 body.host_id, now, now))
    db.audit(user["username"], "ticket_created", {"ticket": tid})
    agent.schedule(tid, "new ticket")
    return {"id": tid}


@app.get("/api/tickets/{tid}")
def get_ticket(tid: int, user=Depends(current_user)):
    t = _ticket_for(user, tid)
    staff_view = is_staff(user)
    msgs = db.q("SELECT * FROM messages WHERE ticket_id=? " + ("" if staff_view else "AND internal=0 ") + "ORDER BY id", (tid,))
    out = {"ticket": t, "messages": msgs}
    if staff_view:
        out["actions"] = db.q("SELECT a.*, h.name host_name FROM actions a LEFT JOIN hosts h ON h.id=a.host_id "
                              "WHERE ticket_id=? ORDER BY a.id", (tid,))
        host = db.one("SELECT name FROM hosts WHERE id=?", (t["host_id"],)) if t["host_id"] else None
        out["monitor_links"] = ([{"name": i["name"], "url": monitoring.link_for(i, host["name"] if host else "")}
                                 for i in db.q("SELECT * FROM integrations WHERE enabled=1")]
                                if has(user, "monitoring.view") else [])
        if t["user_id"]:
            out["requester"] = db.one("SELECT username, full_name, email, phone FROM users WHERE id=?", (t["user_id"],))
    return out


class Msg(BaseModel):
    content: str
    internal: bool = False
    ask_ai: bool = True


@app.post("/api/tickets/{tid}/messages")
def post_message(tid: int, body: Msg, user=Depends(current_user)):
    t = _ticket_for(user, tid)
    if not body.content.strip():
        raise HTTPException(400, "Empty message")
    as_staff = has(user, "ticket.update") and t["user_id"] != user["id"]
    role = "tech" if as_staff else "user"
    db.add_message(tid, role, body.content.strip()[:20000], author=user["username"],
                   internal=1 if (body.internal and as_staff) else 0)
    if t["status"] in ("resolved", "closed") and not as_staff:
        db.ex("UPDATE tickets SET status='triage' WHERE id=?", (tid,))
    if body.ask_ai or not as_staff:
        agent.schedule(tid, "new message")
    return {"ok": True}


class TicketUpdate(BaseModel):
    status: Optional[str] = None
    priority: Optional[str] = None
    host_id: Optional[int] = None
    category: Optional[str] = None
    team_id: Optional[int] = None       # 0 = clear
    assignee_id: Optional[int] = None   # 0 = unassign


@app.patch("/api/tickets/{tid}")
def update_ticket(tid: int, body: TicketUpdate, user=Depends(current_user)):
    t = _ticket_for(user, tid)
    staff = has(user, "ticket.update")
    changes = body.model_dump(exclude_none=True)
    if not staff:
        if set(changes) - {"status"} or body.status not in ("closed", "resolved"):
            raise HTTPException(403, "You can only close or resolve your own tickets")
    if body.status:
        if body.status not in agent.STATUSES:
            raise HTTPException(400, "bad status")
        db.ex("UPDATE tickets SET status=? WHERE id=?", (body.status, tid))
        db.add_message(tid, "system", f"Status set to {body.status.replace('_', ' ')} by {user['username']}")
    if staff:
        if body.priority in ("low", "normal", "high", "critical"):
            db.ex("UPDATE tickets SET priority=? WHERE id=?", (body.priority, tid))
        if body.host_id is not None:
            db.ex("UPDATE tickets SET host_id=? WHERE id=?", (body.host_id or None, tid))
        if body.category is not None:
            if body.category and body.category not in db.CATEGORIES:
                raise HTTPException(400, "bad category")
            db.ex("UPDATE tickets SET category=? WHERE id=?", (body.category or None, tid))
        if body.team_id is not None:
            if not has(user, "ticket.assign"):
                raise HTTPException(403, "Your role cannot reassign tickets")
            db.ex("UPDATE tickets SET team_id=? WHERE id=?", (body.team_id or None, tid))
            name = db.one("SELECT name FROM teams WHERE id=?", (body.team_id,)) if body.team_id else None
            db.add_message(tid, "system", f"Team set to {name['name'] if name else 'none'} by {user['username']}", internal=1)
        if body.assignee_id is not None:
            self_take = body.assignee_id in (user["id"], 0) and (t["assignee_id"] in (None, user["id"]))
            if not (has(user, "ticket.assign") or self_take):
                raise HTTPException(403, "Your role can only take unassigned tickets for yourself")
            if body.assignee_id:
                target = db.one("SELECT id, username, role FROM users WHERE id=? AND disabled=0", (body.assignee_id,))
                if not target:
                    raise HTTPException(400, "Unknown person")
            db.ex("UPDATE tickets SET assignee_id=? WHERE id=?", (body.assignee_id or None, tid))
            db.add_message(tid, "system", (f"Assigned to {target['username']}" if body.assignee_id else "Unassigned")
                           + f" by {user['username']}", internal=1)
    db.ex("UPDATE tickets SET updated=? WHERE id=?", (time.time(), tid))
    db.audit(user["username"], "ticket_updated", {"ticket": tid, **changes})
    return {"ok": True, "previous": t["status"]}


@app.post("/api/tickets/{tid}/rerun")
def rerun(tid: int, user=Depends(need("ticket.update"))):
    _ticket_for(user, tid)
    agent.schedule(tid, f"rerun by {user['username']}")
    return {"ok": True}


@app.post("/api/tickets/{tid}/kb")
def kb_article(tid: int, user=Depends(need("kb.write"))):
    _ticket_for(user, tid)
    try:
        return {"markdown": agent.summarize_for_kb(tid)}
    except Exception as e:
        raise HTTPException(502, f"AI unavailable: {e}")


# ------------------------------------------------------------------ actions (approval queue)
class ManualAction(BaseModel):
    kind: str            # command | collect_logs | test
    host_id: Optional[int] = None
    command: str = ""
    test: str = ""
    target: str = ""
    port: Optional[int] = None
    reason: str = ""


@app.post("/api/tickets/{tid}/actions")
def manual_action(tid: int, body: ManualAction, user=Depends(need("action.diagnose", "action.approve", any_of=True))):
    _ticket_for(user, tid)
    if body.kind == "test":
        if not has(user, "action.diagnose"):
            raise HTTPException(403, "Your role cannot run diagnostics")
        cmd = f"{body.test} {body.target}" + (f":{body.port}" if body.port else "")
        aid = agent._new_action(tid, None, "test", cmd, body.reason, "read_only", "approved", user["username"])
        agent.run_action_async(aid, user["username"])
        return {"id": aid}
    host = db.one("SELECT * FROM hosts WHERE id=?", (body.host_id,))
    if not host:
        raise HTTPException(400, "Pick a host")
    if body.kind == "collect_logs":
        cmd, risk = "standard log bundle", "read_only"
    elif body.kind == "command" and body.command.strip():
        cmd = body.command.strip()
        risk = "read_only" if executors.is_read_only(host["kind"], cmd) else "change"
    else:
        raise HTTPException(400, "Nothing to run")
    if risk == "change" and not has(user, "action.approve"):
        # Not allowed to run it directly: queue it for someone who can approve changes.
        aid = agent._new_action(tid, host["id"], body.kind, cmd, body.reason or f"requested by {user['username']}",
                                risk, "proposed", user["username"])
        db.add_message(tid, "system", f"Action #{aid} on {host['name']} requested by {user['username']}, waiting for approval: {cmd}", internal=1)
        db.ex("UPDATE tickets SET status='awaiting_approval' WHERE id=?", (tid,))
        return {"id": aid, "queued": True}
    if risk == "read_only" and not has(user, "action.diagnose") and not has(user, "action.approve"):
        raise HTTPException(403, "Your role cannot run diagnostics")
    aid = agent._new_action(tid, host["id"], body.kind, cmd, body.reason or "manual", risk, "approved", user["username"])
    agent.run_action_async(aid, user["username"])
    return {"id": aid}


@app.get("/api/actions")
def list_actions(status: str = "proposed", user=Depends(need("action.diagnose", "action.approve", any_of=True))):
    where, args = ticket_scope_sql(user)
    return db.q("SELECT a.*, h.name host_name, h.kind host_kind, t.title ticket_title FROM actions a "
                "LEFT JOIN hosts h ON h.id=a.host_id JOIN tickets t ON t.id=a.ticket_id "
                f"WHERE (?='' OR a.status=?) AND {where} ORDER BY a.id DESC LIMIT 300", [status, status, *args])


class Approve(BaseModel):
    command: Optional[str] = None   # approver may edit before approving
    note: str = ""


def _pending_action(user, aid):
    a = db.one("SELECT * FROM actions WHERE id=?", (aid,))
    if not a or a["status"] != "proposed":
        raise HTTPException(400, "Action is not waiting for approval")
    _ticket_for(user, a["ticket_id"])
    return a


@app.post("/api/actions/{aid}/approve")
def approve(aid: int, body: Approve, user=Depends(need("action.approve"))):
    a = _pending_action(user, aid)
    if body.command and body.command.strip() != a["command"] and a["kind"] == "command":
        db.ex("UPDATE actions SET command=? WHERE id=?", (body.command.strip(), aid))
        db.audit(user["username"], "action_edited", {"action": aid, "from": a["command"], "to": body.command.strip()})
    db.ex("UPDATE actions SET status='approved', approved_by=? WHERE id=?", (user["username"], aid))
    db.audit(user["username"], "action_approved", {"action": aid, "note": body.note})
    db.add_message(a["ticket_id"], "system", f"Action #{aid} approved by {user['username']}"
                   + (f": {body.note}" if body.note else ""), internal=1)
    agent.run_action_async(aid, user["username"])
    return {"ok": True}


@app.post("/api/actions/{aid}/reject")
def reject(aid: int, body: Approve, user=Depends(need("action.approve"))):
    a = _pending_action(user, aid)
    db.ex("UPDATE actions SET status='rejected', approved_by=?, finished=? WHERE id=?", (user["username"], time.time(), aid))
    db.audit(user["username"], "action_rejected", {"action": aid, "note": body.note})
    db.add_message(a["ticket_id"], "tool", f"Technician {user['username']} REJECTED action #{aid} "
                   f"`{a['command']}`. Reason: {body.note or 'none given'}. Propose a different approach.", internal=1)
    agent.schedule(a["ticket_id"], "action rejected")
    return {"ok": True}


@app.get("/api/actions/{aid}/artifact")
def artifact(aid: int, user=Depends(need("action.diagnose", "action.approve", any_of=True))):
    a = db.one("SELECT ticket_id, artifact FROM actions WHERE id=?", (aid,))
    if not a or not a["artifact"]:
        raise HTTPException(404, "No file")
    _ticket_for(user, a["ticket_id"])
    path = (LOG_DIR / a["artifact"]).resolve()
    if LOG_DIR.resolve() not in path.parents:
        raise HTTPException(400, "bad path")
    return FileResponse(path, filename=path.name, media_type="text/plain")


# ------------------------------------------------------------------ hosts
class HostIn(BaseModel):
    name: str
    address: str
    kind: str = "linux"
    port: Optional[int] = None
    credential_id: Optional[int] = None
    winrm_transport: str = "ntlm"
    winrm_https: bool = False
    owner_user_id: Optional[int] = None
    notes: str = ""
    allow_auto_fix: bool = False


@app.get("/api/hosts")
def hosts(user=Depends(current_user)):
    if not is_staff(user):  # requesters pick a machine by name only
        return db.q("SELECT id, name FROM hosts ORDER BY name")
    return db.q("SELECT h.*, c.name credential_name FROM hosts h LEFT JOIN credentials c ON c.id=h.credential_id ORDER BY h.name")


@app.get("/api/meta")
def meta(user=Depends(current_user)):
    return {"host_kinds": executors.HOST_KINDS, "monitor_kinds": monitoring.KINDS,
            "tests": {k: v[1] for k, v in executors.TESTS.items()}, "categories": db.CATEGORIES,
            "permissions": PERMISSIONS,
            "roles": db.q("SELECT name, label FROM roles ORDER BY sort, label")}


def _host_values(b: HostIn):
    if b.kind not in executors.HOST_KINDS:
        raise HTTPException(400, "Unknown host type")
    return (b.name.strip(), b.address.strip(), b.kind, b.port, b.credential_id, b.winrm_transport,
            1 if b.winrm_https else 0, b.owner_user_id, b.notes, int(b.allow_auto_fix))


@app.post("/api/hosts")
def add_host(b: HostIn, user=Depends(need("hosts.manage"))):
    licence.check("hosts")
    hid = db.ex("INSERT INTO hosts(name,address,kind,port,credential_id,winrm_transport,winrm_https,owner_user_id,notes,allow_auto_fix,created) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?)", _host_values(b) + (time.time(),))
    db.audit(user["username"], "host_added", {"host": b.name})
    return {"id": hid}


@app.put("/api/hosts/{hid}")
def edit_host(hid: int, b: HostIn, user=Depends(need("hosts.manage"))):
    db.ex("UPDATE hosts SET name=?,address=?,kind=?,port=?,credential_id=?,winrm_transport=?,winrm_https=?,owner_user_id=?,notes=?,"
          "allow_auto_fix=? WHERE id=?", _host_values(b) + (hid,))
    db.audit(user["username"], "host_updated", {"host": b.name})
    return {"ok": True}


@app.delete("/api/hosts/{hid}")
def del_host(hid: int, user=Depends(need("hosts.manage"))):
    db.ex("DELETE FROM hosts WHERE id=?", (hid,))
    db.audit(user["username"], "host_deleted", {"host": hid})
    return {"ok": True}


@app.post("/api/hosts/{hid}/check")
def check_host(hid: int, user=Depends(need("action.diagnose"))):
    h = db.one("SELECT * FROM hosts WHERE id=?", (hid,))
    if not h:
        raise HTTPException(404)
    cmd = {"windows": "hostname; whoami", "network": "show clock"}.get(executors.family(h["kind"]), "hostname; whoami; uptime")
    try:
        rc, out = executors.execute_on_host(hid, cmd)
        ok = rc == 0
    except Exception as e:
        ok, out = False, f"{type(e).__name__}: {e}"
    db.audit(user["username"], "host_check", {"host": h["name"], "ok": ok})
    return {"ok": ok, "output": out[-3000:]}


# ------------------------------------------------------------------ credentials (write-only secrets)
class CredIn(BaseModel):
    name: str
    kind: str = "password"      # password | ssh_key | api_token
    username: str = ""
    secret: str = ""            # blank on edit = keep existing
    enable_secret: str = ""     # switch enable password, or SSH key passphrase
    notes: str = ""


@app.get("/api/credentials")
def creds(user=Depends(need("credentials.manage", "hosts.manage", "monitoring.manage", any_of=True))):
    # Names only are needed to pick a credential for a system or monitor; secrets never leave the server.
    return db.q("SELECT id,name,kind,username,notes,created_by,created,updated, "
                "secret_enc IS NOT NULL has_secret, enable_secret_enc IS NOT NULL has_enable, "
                "(SELECT COUNT(*) FROM hosts h WHERE h.credential_id=credentials.id) used_by FROM credentials ORDER BY name")


@app.post("/api/credentials")
def add_cred(b: CredIn, user=Depends(need("credentials.manage"))):
    if b.kind not in ("password", "ssh_key", "api_token"):
        raise HTTPException(400, "bad kind")
    now = time.time()
    cid = db.ex("INSERT INTO credentials(name,kind,username,secret_enc,enable_secret_enc,notes,created_by,created,updated) "
                "VALUES(?,?,?,?,?,?,?,?,?)", (b.name.strip(), b.kind, b.username.strip(), encrypt(b.secret),
                                              encrypt(b.enable_secret), b.notes, user["username"], now, now))
    db.audit(user["username"], "credential_added", {"credential": b.name})
    return {"id": cid}


@app.put("/api/credentials/{cid}")
def edit_cred(cid: int, b: CredIn, user=Depends(need("credentials.manage"))):
    db.ex("UPDATE credentials SET name=?,kind=?,username=?,notes=?,updated=? WHERE id=?",
          (b.name.strip(), b.kind, b.username.strip(), b.notes, time.time(), cid))
    if b.secret:
        db.ex("UPDATE credentials SET secret_enc=? WHERE id=?", (encrypt(b.secret), cid))
    if b.enable_secret:
        db.ex("UPDATE credentials SET enable_secret_enc=? WHERE id=?", (encrypt(b.enable_secret), cid))
    db.audit(user["username"], "credential_updated", {"credential": b.name, "secret_changed": bool(b.secret)})
    return {"ok": True}


@app.delete("/api/credentials/{cid}")
def del_cred(cid: int, user=Depends(need("credentials.manage"))):
    db.ex("UPDATE hosts SET credential_id=NULL WHERE credential_id=?", (cid,))
    db.ex("UPDATE integrations SET credential_id=NULL WHERE credential_id=?", (cid,))
    db.ex("DELETE FROM credentials WHERE id=?", (cid,))
    db.audit(user["username"], "credential_deleted", {"credential": cid})
    return {"ok": True}


# ------------------------------------------------------------------ monitoring integrations
class IntegIn(BaseModel):
    name: str
    kind: str
    base_url: str
    token: str = ""             # blank on edit = keep
    credential_id: Optional[int] = None
    link_template: str = ""
    verify_tls: bool = True
    ca_pem: str = ""            # trust this self-signed certificate (PEM) instead of turning verification off
    enabled: bool = True


@app.get("/api/integrations")
def integrations(user=Depends(need("monitoring.view"))):
    rows = db.q("SELECT id,name,kind,base_url,credential_id,link_template,verify_tls,enabled,webhook_key,ca_pem, "
                "token_enc IS NOT NULL has_token FROM integrations ORDER BY name")
    for r in rows:
        r["link"] = monitoring.link_for(r)
        key = r.pop("webhook_key")
        r["has_ca"] = bool(r.pop("ca_pem"))
        if has(user, "monitoring.manage"):
            r["webhook_path"] = f"/api/webhooks/{r['id']}/{key}"
            if LOCAL_PORT:
                r["webhook_local"] = f"http://127.0.0.1:{LOCAL_PORT}/api/webhooks/{r['id']}/{key}"
    return rows


def _check_pem(pem):
    pem = (pem or "").strip()
    if pem and not re.fullmatch(r"(-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----\s*)+", pem):
        raise HTTPException(400, "The CA certificate must be PEM text (-----BEGIN CERTIFICATE----- ...)")
    return pem or None


@app.post("/api/integrations")
def add_integ(b: IntegIn, user=Depends(need("monitoring.manage"))):
    if b.kind not in monitoring.KINDS:
        raise HTTPException(400, "Unknown monitoring type")
    iid = db.ex("INSERT INTO integrations(name,kind,base_url,token_enc,credential_id,link_template,verify_tls,enabled,webhook_key,ca_pem,created) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?)", (b.name.strip(), b.kind, b.base_url.strip().rstrip("/"), encrypt(b.token),
                                                  b.credential_id, b.link_template.strip(), int(b.verify_tls), int(b.enabled),
                                                  secrets.token_urlsafe(24), _check_pem(b.ca_pem), time.time()))
    db.audit(user["username"], "integration_added", {"name": b.name, "kind": b.kind})
    return {"id": iid}


@app.put("/api/integrations/{iid}")
def edit_integ(iid: int, b: IntegIn, user=Depends(need("monitoring.manage"))):
    db.ex("UPDATE integrations SET name=?,kind=?,base_url=?,credential_id=?,link_template=?,verify_tls=?,enabled=? WHERE id=?",
          (b.name.strip(), b.kind, b.base_url.strip().rstrip("/"), b.credential_id, b.link_template.strip(),
           int(b.verify_tls), int(b.enabled), iid))
    if b.token:
        db.ex("UPDATE integrations SET token_enc=? WHERE id=?", (encrypt(b.token), iid))
    if b.ca_pem.strip():
        db.ex("UPDATE integrations SET ca_pem=? WHERE id=?", (_check_pem(b.ca_pem), iid))
    db.audit(user["username"], "integration_updated", {"name": b.name})
    return {"ok": True}


@app.delete("/api/integrations/{iid}")
def del_integ(iid: int, user=Depends(need("monitoring.manage"))):
    db.ex("DELETE FROM integrations WHERE id=?", (iid,))
    db.audit(user["username"], "integration_deleted", {"id": iid})
    return {"ok": True}


@app.post("/api/integrations/{iid}/test")
def test_integ(iid: int, user=Depends(need("monitoring.view"))):
    i = db.one("SELECT * FROM integrations WHERE id=?", (iid,))
    if not i:
        raise HTTPException(404)
    ok, out = monitoring.test(i)
    return {"ok": ok, "output": out}


def _find_host(*texts):
    for t in texts:
        if not t:
            continue
        h = db.one("SELECT id FROM hosts WHERE lower(name)=lower(?) OR address=?", (t, t))
        if h:
            return h["id"]
    blob = " ".join(x for x in texts if x).lower()
    for h in db.q("SELECT id, name, address FROM hosts"):
        if re.search(r"\b" + re.escape(h["name"].lower()) + r"\b", blob) or h["address"] in blob:
            return h["id"]
    return None


def _open_alert_ticket(i, alert):
    """alert: dict(title, body, host, priority, key). Dedupes on key among open tickets."""
    existing = db.one("SELECT id FROM tickets WHERE alert_key=? AND status NOT IN ('resolved','closed')", (alert["key"],))
    if existing:
        db.add_message(existing["id"], "system", f"Alert fired again from {i['name']}:\n{alert['body'][:3000]}")
        return existing["id"], True
    now = time.time()
    tid = db.ex("INSERT INTO tickets(user_id,title,description,priority,host_id,source,status,category,alert_key,created,updated) "
                "VALUES(NULL,?,?,?,?,?,'new','monitoring_alert',?,?,?)",
                (alert["title"][:200], alert["body"], alert["priority"], _find_host(alert["host"], alert["title"], alert["body"]),
                 f"monitor:{i['name']}", alert["key"], now, now))
    db.audit(f"webhook:{i['name']}", "ticket_created", {"ticket": tid})
    routing.route(tid, "monitoring_alert", actor=f"webhook:{i['name']}")
    agent.schedule(tid, "monitor alert")
    return tid, False


@app.post("/api/webhooks/{iid}/{key}")
async def webhook(iid: int, key: str, request: Request):
    i = db.one("SELECT * FROM integrations WHERE id=? AND enabled=1", (iid,))
    if not i or not secrets.compare_digest(i["webhook_key"] or "", key):
        raise HTTPException(404)
    try:
        payload = await request.json()
    except Exception:
        payload = (await request.body()).decode(errors="replace")
    result = {"ok": True, "opened": [], "updated": []}
    for ev in monitoring.parse_webhook(i["kind"], payload):
        if ev["event"] == "open":
            why = monitoring.ignore_reason(i, ev)
            if why:
                db.audit(f"webhook:{i['name']}", "alert_ignored", {"alert": ev["title"], "reason": why})
                result.setdefault("ignored", []).append(ev["title"])
                continue
            tid, dup = _open_alert_ticket(i, ev)
            result["updated" if dup else "opened"].append(tid)
        else:  # reminder / resolved: note it on the matching open ticket, never open a new one
            t = db.one("SELECT id FROM tickets WHERE alert_key=? AND status NOT IN ('resolved','closed')", (ev["key"],))
            if t:
                word = "reports this RESOLVED" if ev["event"] == "resolved" else "says this is still open"
                db.add_message(t["id"], "system", f"{i['name']} {word}: {ev['title']}")
                if ev["event"] == "resolved":
                    agent.schedule(t["id"], "monitor resolved")
                result["updated"].append(t["id"])
    return result


# ------------------------------------------------------------------ tools for technicians
class SearchIn(BaseModel):
    query: str


@app.post("/api/search")
def web_search(b: SearchIn, user=Depends(need("tools.use"))):
    db.audit(user["username"], "web_search", b.query)
    return websearch.search(b.query, limit=8)


class TestIn(BaseModel):
    test: str
    target: str
    port: Optional[int] = None


@app.post("/api/tests")
def run_test(b: TestIn, user=Depends(need("tools.use"))):
    try:
        rc, out = executors.run_test(b.test, b.target, b.port)
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.audit(user["username"], "test", b.model_dump())
    return {"rc": rc, "output": out}


# ------------------------------------------------------------------ staff: people, teams, roles
class UserIn(BaseModel):
    username: str
    full_name: str = ""
    email: str = ""
    role: str = "user"
    password: str = ""
    disabled: bool = False
    title: str = ""
    phone: str = ""
    skills: str = ""
    available: bool = True
    team_ids: list[int] = []


def _set_user_teams(uid, team_ids):
    keep_leads = {r["team_id"] for r in db.q("SELECT team_id FROM team_members WHERE user_id=? AND is_lead=1", (uid,))}
    db.ex("DELETE FROM team_members WHERE user_id=?", (uid,))
    for t in set(team_ids):
        db.ex("INSERT OR IGNORE INTO team_members(team_id,user_id,is_lead) VALUES(?,?,?)", (t, uid, int(t in keep_leads)))


@app.get("/api/users")
def users(user=Depends(need("staff.manage"))):
    rows = db.q("SELECT u.id,u.username,u.full_name,u.email,u.role,u.must_change,u.disabled,u.created,u.title,u.phone,"
                "u.skills,COALESCE(u.available,1) available, r.label role_label FROM users u "
                "LEFT JOIN roles r ON r.name=u.role ORDER BY u.username")
    teams = db.q("SELECT m.user_id, m.team_id, m.is_lead, t.name FROM team_members m JOIN teams t ON t.id=m.team_id")
    for r in rows:
        mine = [t for t in teams if t["user_id"] == r["id"]]
        r["team_ids"] = [t["team_id"] for t in mine]
        r["teams"] = [t["name"] + (" (lead)" if t["is_lead"] else "") for t in mine]
    return rows


# Rights that only an administrator can hand out (to a role, or by putting someone in a role that has them).
ADMIN_ONLY = {"credentials.manage", "settings.manage", "monitoring.manage"}


def _check_role_change(actor, role):
    if role not in role_names():
        raise HTTPException(400, "Unknown role")
    if actor["role"] == "admin":
        return
    from .security import perms_for
    if role == "admin" or (perms_for(role) & ADMIN_ONLY) - set(actor["perms"]):
        raise HTTPException(403, "Only an administrator can give someone a role with administrator rights")


@app.post("/api/users")
def add_user(b: UserIn, user=Depends(need("staff.manage"))):
    _check_role_change(user, b.role)
    if not re.fullmatch(r"[A-Za-z0-9._@-]{2,60}", b.username.strip()):
        raise HTTPException(400, "Username: 2-60 letters, digits, . _ @ -")
    if (p := password_problem(b.password)):
        raise HTTPException(400, p)
    if db.one("SELECT id FROM users WHERE username=?", (b.username.strip(),)):
        raise HTTPException(400, "That username is taken")
    if licence.role_is_staff(b.role):
        licence.check("staff")
    uid = db.ex("INSERT INTO users(username,full_name,email,password_hash,role,must_change,created,title,phone,skills,available) "
                "VALUES(?,?,?,?,?,1,?,?,?,?,?)",
                (b.username.strip(), b.full_name, b.email, hash_password(b.password), b.role, time.time(),
                 b.title, b.phone, b.skills, int(b.available)))
    _set_user_teams(uid, b.team_ids)
    db.audit(user["username"], "user_added", {"username": b.username, "role": b.role, "teams": b.team_ids})
    return {"id": uid}


@app.put("/api/users/{uid}")
def edit_user(uid: int, b: UserIn, user=Depends(need("staff.manage"))):
    old = db.one("SELECT * FROM users WHERE id=?", (uid,))
    if not old:
        raise HTTPException(404)
    if old["role"] != b.role:
        _check_role_change(user, b.role)
        if old["role"] == "admin" and user["role"] != "admin":
            raise HTTPException(403, "Only an administrator can change an administrator's role")
    if old["role"] == "admin" and user["role"] != "admin" and (b.disabled or b.password):
        raise HTTPException(403, "Only an administrator can disable or reset an administrator")
    if uid == user["id"] and (b.role != old["role"] or b.disabled):
        raise HTTPException(400, "You cannot change your own role or disable yourself")
    was_staff = licence.role_is_staff(old["role"]) and not old["disabled"]
    if not b.disabled and licence.role_is_staff(b.role) and not was_staff:
        licence.check("staff")
    if old["role"] == "admin" and (b.role != "admin" or b.disabled):
        if db.one("SELECT COUNT(*) n FROM users WHERE role='admin' AND disabled=0 AND id<>?", (uid,))["n"] == 0:
            raise HTTPException(400, "This is the last active administrator")
    db.ex("UPDATE users SET full_name=?,email=?,role=?,disabled=?,title=?,phone=?,skills=?,available=? WHERE id=?",
          (b.full_name, b.email, b.role, int(b.disabled), b.title, b.phone, b.skills, int(b.available), uid))
    _set_user_teams(uid, b.team_ids)
    if b.password:
        if (p := password_problem(b.password)):
            raise HTTPException(400, p)
        db.ex("UPDATE users SET password_hash=?, must_change=1 WHERE id=?", (hash_password(b.password), uid))
    if b.password or b.disabled or b.role != old["role"]:
        db.ex("DELETE FROM sessions WHERE user_id=?", (uid,))
    db.audit(user["username"], "user_updated", {"id": uid, "role": b.role, "disabled": b.disabled,
                                                "pw_reset": bool(b.password), "teams": b.team_ids})
    return {"ok": True}


@app.get("/api/staff")
def staff_list(user=Depends(need("ticket.update"))):
    """People who can work tickets, with their teams and current load - for assignment and the dashboard."""
    from .security import perms_for
    rows = db.q("SELECT u.id,u.username,u.full_name,u.title,u.role,COALESCE(u.available,1) available,r.label role_label,"
                "(SELECT COUNT(*) FROM tickets t WHERE t.assignee_id=u.id AND t.status NOT IN ('resolved','closed')) open_n "
                "FROM users u LEFT JOIN roles r ON r.name=u.role WHERE u.disabled=0 ORDER BY u.full_name, u.username")
    teams = db.q("SELECT user_id, team_id FROM team_members")
    out = []
    for r in rows:
        p = perms_for(r["role"])
        if "ticket.update" in p and ("ticket.view_team" in p or "ticket.view_all" in p):
            r["team_ids"] = [t["team_id"] for t in teams if t["user_id"] == r["id"]]
            out.append(r)
    return out


class TeamIn(BaseModel):
    name: str
    description: str = ""
    categories: list[str] = []
    email: str = ""
    members: list[dict] = []    # [{user_id, is_lead}]


@app.get("/api/teams")
def teams(user=Depends(current_user)):
    if not is_staff(user):
        raise HTTPException(403)
    rows = db.q("SELECT t.*, (SELECT COUNT(*) FROM tickets x WHERE x.team_id=t.id AND x.status NOT IN ('resolved','closed')) open_n, "
                "(SELECT COUNT(*) FROM tickets x WHERE x.team_id=t.id AND x.assignee_id IS NULL AND x.status NOT IN ('resolved','closed')) unassigned_n "
                "FROM teams t ORDER BY t.name")
    mem = db.q("SELECT m.team_id, m.user_id, m.is_lead, u.username, u.full_name, COALESCE(u.available,1) available "
               "FROM team_members m JOIN users u ON u.id=m.user_id WHERE u.disabled=0 ORDER BY m.is_lead DESC, u.username")
    for t in rows:
        t["categories"] = [c for c in (t["categories"] or "").split(",") if c]
        t["members"] = [m for m in mem if m["team_id"] == t["id"]]
    return rows


def _save_team(tid, b: TeamIn):
    bad = [c for c in b.categories if c not in db.CATEGORIES]
    if bad:
        raise HTTPException(400, f"Unknown categories: {bad}")
    db.ex("DELETE FROM team_members WHERE team_id=?", (tid,))
    for m in b.members:
        db.ex("INSERT OR IGNORE INTO team_members(team_id,user_id,is_lead) VALUES(?,?,?)",
              (tid, int(m["user_id"]), int(bool(m.get("is_lead")))))


@app.post("/api/teams")
def add_team(b: TeamIn, user=Depends(need("staff.manage"))):
    if not b.name.strip():
        raise HTTPException(400, "Name required")
    tid = db.ex("INSERT INTO teams(name,description,categories,email,created) VALUES(?,?,?,?,?)",
                (b.name.strip(), b.description, ",".join(b.categories), b.email, time.time()))
    _save_team(tid, b)
    db.audit(user["username"], "team_added", {"team": b.name, "categories": b.categories})
    return {"id": tid}


@app.put("/api/teams/{tid}")
def edit_team(tid: int, b: TeamIn, user=Depends(need("staff.manage"))):
    db.ex("UPDATE teams SET name=?,description=?,categories=?,email=? WHERE id=?",
          (b.name.strip(), b.description, ",".join(b.categories), b.email, tid))
    _save_team(tid, b)
    db.audit(user["username"], "team_updated", {"team": b.name, "categories": b.categories, "members": len(b.members)})
    return {"ok": True}


@app.delete("/api/teams/{tid}")
def del_team(tid: int, user=Depends(need("staff.manage"))):
    db.ex("UPDATE tickets SET team_id=NULL WHERE team_id=?", (tid,))
    db.ex("DELETE FROM teams WHERE id=?", (tid,))
    db.audit(user["username"], "team_deleted", {"team": tid})
    return {"ok": True}


class RoleIn(BaseModel):
    name: str = ""
    label: str
    description: str = ""
    permissions: list[str] = []


@app.get("/api/roles")
def roles(user=Depends(need("staff.manage"))):
    rows = db.q("SELECT r.*, (SELECT COUNT(*) FROM users u WHERE u.role=r.name AND u.disabled=0) people FROM roles r ORDER BY sort, label")
    for r in rows:
        r["permissions"] = sorted(PERMISSIONS) if r["name"] == "admin" else json.loads(r["permissions"])
    return rows


def _check_perms(user, perms):
    bad = [p for p in perms if p not in PERMISSIONS]
    if bad:
        raise HTTPException(400, f"Unknown permissions: {bad}")
    if user["role"] != "admin":
        extra = (set(perms) & ADMIN_ONLY) - set(user["perms"])
        if extra:
            raise HTTPException(403, f"Only an administrator can grant: {sorted(extra)}")


@app.post("/api/roles")
def add_role(b: RoleIn, user=Depends(need("staff.manage"))):
    name = re.sub(r"[^a-z0-9_]", "_", (b.name or b.label).strip().lower())[:40]
    if not name or db.one("SELECT name FROM roles WHERE name=?", (name,)):
        raise HTTPException(400, "Pick a unique role name")
    _check_perms(user, b.permissions)
    db.ex("INSERT INTO roles(name,label,description,permissions,builtin,sort) VALUES(?,?,?,?,0,500)",
          (name, b.label.strip(), b.description, json.dumps(sorted(set(b.permissions)))))
    db.audit(user["username"], "role_added", {"role": name, "permissions": b.permissions})
    return {"name": name}


@app.put("/api/roles/{name}")
def edit_role(name: str, b: RoleIn, user=Depends(need("staff.manage"))):
    r = db.one("SELECT * FROM roles WHERE name=?", (name,))
    if not r:
        raise HTTPException(404)
    if name == "admin":
        raise HTTPException(400, "The Administrator role always has every permission")
    if name == user["role"] and user["role"] != "admin":
        raise HTTPException(400, "You cannot change your own role's permissions")
    if user["role"] != "admin" and (set(json.loads(r["permissions"])) & ADMIN_ONLY) - set(user["perms"]):
        raise HTTPException(403, "Only an administrator can change a role with administrator rights")
    _check_perms(user, b.permissions)
    db.ex("UPDATE roles SET label=?, description=?, permissions=? WHERE name=?",
          (b.label.strip() or r["label"], b.description, json.dumps(sorted(set(b.permissions))), name))
    db.audit(user["username"], "role_updated", {"role": name, "from": json.loads(r["permissions"]), "to": b.permissions})
    return {"ok": True}


@app.delete("/api/roles/{name}")
def del_role(name: str, user=Depends(need("staff.manage"))):
    r = db.one("SELECT * FROM roles WHERE name=?", (name,))
    if not r or r["builtin"]:
        raise HTTPException(400, "Built-in roles cannot be deleted")
    if db.one("SELECT COUNT(*) n FROM users WHERE role=?", (name,))["n"]:
        raise HTTPException(400, "Move the people in this role to another role first")
    db.ex("DELETE FROM roles WHERE name=?", (name,))
    db.audit(user["username"], "role_deleted", {"role": name})
    return {"ok": True}


# ------------------------------------------------------------------ edition, licence, sponsor cards
@app.get("/api/licence")
def get_licence(user=Depends(need("settings.manage"))):
    lic = licence.current()
    return {**lic, "usage": licence.usage(), "feature_labels": licence.FEATURES, "limit_labels": licence.LIMIT_LABELS,
            "upgrade_url": licence.UPGRADE_URL}


class LicenceIn(BaseModel):
    text: str


@app.put("/api/licence")
def put_licence(b: LicenceIn, user=Depends(need("settings.manage"))):
    try:
        p = licence.install(b.text)
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.audit(user["username"], "licence_installed", {"lid": p.get("lid"), "customer": p.get("customer"),
                                                     "edition": p.get("edition"), "expires": p.get("expires")})
    return get_licence(user)


@app.delete("/api/licence")
def del_licence(user=Depends(need("settings.manage"))):
    old = licence.current()
    licence.remove()
    db.audit(user["username"], "licence_removed", {"lid": old.get("lid")})
    return {"ok": True}


@app.get("/api/sponsor")
def sponsor(slot: str = "", user=Depends(current_user)):
    """One sponsor card for the free edition (staff only). Nothing about the viewer is sent anywhere."""
    if licence.has("no_ads") or not is_staff(user):
        return {"card": None}
    card = licence.pick_card(seed=f"{user['id']}-{slot}-{int(time.time() // 900)}")
    return {"card": card}


# ------------------------------------------------------------------ AI auto-fix templates (premium)
class FixIn(BaseModel):
    name: str
    family: str
    description: str = ""
    command: str
    params: list[dict] = []
    verify: str = ""
    rollback: str = ""
    auto: bool = False
    enabled: bool = True


@app.get("/api/fixes")
def fixes(user=Depends(need("action.approve", "settings.manage", "hosts.manage", any_of=True))):
    return {"templates": autofix.templates(enabled_only=False), "licensed": licence.has("auto_fix"),
            "enabled": db.get_setting("auto_fix_enabled") == "1",
            "opted_in_hosts": [h["name"] for h in db.q("SELECT name FROM hosts WHERE allow_auto_fix=1 ORDER BY name")]}


def _check_fix(b: FixIn):
    if b.family not in ("linux", "windows", "network"):
        raise HTTPException(400, "Family must be linux, windows or network")
    if not re.fullmatch(r"[a-z0-9_]{2,60}", b.name):
        raise HTTPException(400, "Name: 2-60 lower-case letters, digits or _")
    names = set()
    for p in b.params:
        if not re.fullmatch(r"[a-z_]{1,30}", str(p.get("name", ""))):
            raise HTTPException(400, "Parameter names: lower-case letters and _")
        try:
            re.compile(p.get("pattern", ""))
        except re.error as e:
            raise HTTPException(400, f"Bad pattern for {p['name']}: {e}")
        for probe in ("x;id", "x|id", "x&id", "x`id`", "$(id)", "x>y", "x<y", "x'y", 'x"y', "x\ny", "x\\y"):
            if re.fullmatch(p.get("pattern", ""), probe):
                raise HTTPException(400, f"Pattern for {p['name']} would allow {probe!r}: use a tighter character class")
        names.add(p["name"])
    used = set(re.findall(r"\{(\w+)\}", b.command + b.verify + b.rollback))
    if used - names:
        raise HTTPException(400, f"Placeholders without a parameter: {sorted(used - names)}")
    return json.dumps([{"name": p["name"], "pattern": p["pattern"]} for p in b.params])


@app.post("/api/fixes")
def add_fix(b: FixIn, user=Depends(need("settings.manage"))):
    params = _check_fix(b)
    fid = db.ex("INSERT INTO fix_templates(name,family,description,command,params,verify,rollback,auto,enabled,builtin,created) "
                "VALUES(?,?,?,?,?,?,?,?,?,0,?)", (b.name, b.family, b.description, b.command, params, b.verify, b.rollback,
                                                  int(b.auto), int(b.enabled), time.time()))
    db.audit(user["username"], "fix_template_added", {"name": b.name, "family": b.family, "auto": b.auto, "command": b.command})
    return {"id": fid}


@app.put("/api/fixes/{fid}")
def edit_fix(fid: int, b: FixIn, user=Depends(need("settings.manage"))):
    old = db.one("SELECT * FROM fix_templates WHERE id=?", (fid,))
    if not old:
        raise HTTPException(404)
    if old["builtin"]:   # built-ins: only the switches and description can change
        db.ex("UPDATE fix_templates SET auto=?, enabled=?, description=? WHERE id=?", (int(b.auto), int(b.enabled), b.description, fid))
    else:
        params = _check_fix(b)
        db.ex("UPDATE fix_templates SET name=?,family=?,description=?,command=?,params=?,verify=?,rollback=?,auto=?,enabled=? WHERE id=?",
              (b.name, b.family, b.description, b.command, params, b.verify, b.rollback, int(b.auto), int(b.enabled), fid))
    db.audit(user["username"], "fix_template_updated", {"id": fid, "name": old["name"], "auto": b.auto, "enabled": b.enabled})
    return {"ok": True}


@app.delete("/api/fixes/{fid}")
def del_fix(fid: int, user=Depends(need("settings.manage"))):
    old = db.one("SELECT * FROM fix_templates WHERE id=?", (fid,))
    if not old or old["builtin"]:
        raise HTTPException(400, "Built-in templates can be switched off but not deleted")
    db.ex("DELETE FROM fix_templates WHERE id=?", (fid,))
    db.audit(user["username"], "fix_template_deleted", {"name": old["name"]})
    return {"ok": True}


# ------------------------------------------------------------------ settings / AI
PRIVATE_SETTINGS = {"licence", "install_id", "email_last_poll", "email_last_send"}   # changed only through /api/licence, never shown here


def _public_settings():
    return {k: v for k, v in db.settings().items() if k not in PRIVATE_SETTINGS and not k.startswith("ai_usage_")}


@app.get("/api/settings")
def get_settings(user=Depends(need("settings.manage"))):
    return _public_settings()


@app.put("/api/settings")
def put_settings(body: dict, user=Depends(need("settings.manage"))):
    for k, v in body.items():
        if k in db.DEFAULT_SETTINGS and k not in PRIVATE_SETTINGS:
            db.set_setting(k, v)
    db.audit(user["username"], "settings_changed", {k: v for k, v in body.items() if k not in PRIVATE_SETTINGS})
    return _public_settings()


@app.get("/api/ollama/models")
def models(user=Depends(need("settings.manage"))):
    try:
        return {"ok": True, "models": ollama.list_models(), "url": db.get_setting("ollama_url")}
    except Exception as e:
        return {"ok": False, "error": str(e), "url": db.get_setting("ollama_url")}


@app.get("/api/status")
def status(user=Depends(current_user)):
    if not is_staff(user):
        raise HTTPException(403)
    try:
        ms = ollama.list_models()
        ai = {"ok": True, "detail": f"{len(ms)} models", "model_present": db.get_setting("ollama_model") in ms}
    except Exception as e:
        ai = {"ok": False, "detail": str(e)}
    c = lambda sql: db.one(sql)["n"]
    return {"ai": ai, "model": db.get_setting("ollama_model"),
            "open": c("SELECT COUNT(*) n FROM tickets WHERE status NOT IN ('resolved','closed')"),
            "unassigned": c("SELECT COUNT(*) n FROM tickets WHERE assignee_id IS NULL AND status NOT IN ('resolved','closed')"),
            "awaiting_approval": c("SELECT COUNT(*) n FROM actions WHERE status='proposed'"),
            "hosts": c("SELECT COUNT(*) n FROM hosts"),
            "hosts_without_creds": c("SELECT COUNT(*) n FROM hosts WHERE credential_id IS NULL"),
            "integrations": c("SELECT COUNT(*) n FROM integrations WHERE enabled=1")}


@app.get("/api/audit")
def audit(limit: int = 300, user=Depends(need("audit.view"))):
    return db.q("SELECT * FROM audit ORDER BY id DESC LIMIT ?", (min(limit, 2000),))


# ------------------------------------------------------------------ UI
@app.exception_handler(HTTPException)
async def http_err(request, exc):
    return JSONResponse({"detail": exc.detail}, status_code=exc.status_code)


@app.exception_handler(licence.LimitReached)
async def limit_err(request, exc):
    return JSONResponse({"detail": str(exc), "upgrade": licence.UPGRADE_URL}, status_code=402)


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.get("/")
def index():
    return FileResponse(STATIC_DIR / "index.html")
