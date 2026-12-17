"""Email intake and updates.

Inbound: a background thread checks one mailbox over IMAP. A new email opens a ticket for the sender
(matched to a user by email address, or a requester account is created, depending on the policy).
A reply - recognised by "[Ticket #N]" in the subject or by In-Reply-To/References pointing at one of
our own emails - is added to that ticket, but only when it comes from the ticket's requester or from
staff who can see the ticket; anything else opens a new ticket, so guessing a ticket number gives
nobody access to someone else's ticket.

Outbound: public replies from the AI assistant and technicians are queued in mail_outbox and sent to
the requester over SMTP, a few seconds later and batched per ticket, with retries if the server is down.

Loops: every email we send carries Auto-Submitted: auto-generated, and incoming automatic mail
(Auto-Submitted, bulk/list Precedence, bounces, our own address) is skipped, so two robots can't
reply to each other forever. New tickets per sender are also rate limited.
"""
import email
import email.policy
import html
import imaplib
import re
import secrets
import smtplib
import ssl
import threading
import time
import traceback
from email.message import EmailMessage
from email.utils import formataddr, getaddresses, make_msgid, parseaddr
from html.parser import HTMLParser

from . import agent, db
from .security import get_credential, hash_password, perms_for

MAX_BYTES = 10 * 1024 * 1024        # larger emails are left unread and reported
MAX_NEW_PER_SENDER_HOUR = 10
BATCH_DELAY = 20                    # seconds to wait for more messages on the same ticket before sending
TAG_RE = re.compile(r"\[(?:Ticket|HD)\s*#(\d+)\]", re.I)
REPLY_MARK = "-- Reply above this line to add to your ticket --"

_wake = threading.Event()
_started = False
_poll_lock = threading.Lock()


def setting(k):
    return db.get_setting("email_" + k)


def enabled():
    return setting("enabled") == "1"


# ------------------------------------------------------------------ connections
def _tls_context():
    return ssl.create_default_context()


def imap_connect():
    host, port, sec = setting("imap_host"), int(setting("imap_port") or 993), setting("imap_security")
    if not host:
        raise RuntimeError("No IMAP server set")
    cred = get_credential(int(setting("credential_id") or 0))
    if not cred:
        raise RuntimeError("No mailbox credential chosen")
    if sec == "ssl":
        m = imaplib.IMAP4_SSL(host, port, ssl_context=_tls_context(), timeout=30)
    else:
        m = imaplib.IMAP4(host, port, timeout=30)
        if sec == "starttls":
            m.starttls(ssl_context=_tls_context())
    m.login(setting("username") or cred["username"], cred["secret"])
    return m


def smtp_connect():
    host = setting("smtp_host") or setting("imap_host")
    port, sec = int(setting("smtp_port") or 587), setting("smtp_security")
    if not host:
        raise RuntimeError("No SMTP server set")
    cred = get_credential(int(setting("credential_id") or 0))
    if sec == "ssl":
        s = smtplib.SMTP_SSL(host, port, context=_tls_context(), timeout=30)
    else:
        s = smtplib.SMTP(host, port, timeout=30)
        if sec == "starttls":
            s.starttls(context=_tls_context())
    if cred and setting("smtp_auth") != "0":
        s.login(setting("username") or cred["username"], cred["secret"])
    return s


def test_connection(send_to=""):
    """Try IMAP and SMTP with the saved settings; optionally send a test email. Returns (ok, text)."""
    lines, ok = [], True
    try:
        m = imap_connect()
        typ, data = m.select(setting("folder") or "INBOX", readonly=True)
        lines.append(f"IMAP: signed in, folder {setting('folder') or 'INBOX'} has {data[0].decode() if typ == 'OK' else '?'} messages")
        typ, data = m.search(None, "UNSEEN")
        lines.append(f"IMAP: {len(data[0].split()) if typ == 'OK' else '?'} unread")
        m.logout()
    except Exception as e:
        ok = False
        lines.append(f"IMAP failed: {e}")
    try:
        s = smtp_connect()
        lines.append("SMTP: connected" + (" and signed in" if setting("smtp_auth") != "0" else ""))
        if send_to:
            msg = _build(send_to, f"{db.get_setting('org_name')}: test email",
                         "This is a test email from the helpdesk. Email updates are working.")
            s.send_message(msg)
            lines.append(f"SMTP: test email sent to {send_to}")
        s.quit()
    except Exception as e:
        ok = False
        lines.append(f"SMTP failed: {e}")
    return ok, "\n".join(lines)


# ------------------------------------------------------------------ parsing
class _Text(HTMLParser):
    BLOCK = {"p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "table", "blockquote"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out, self.skip = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in ("style", "script", "head"):
            self.skip += 1
        elif tag in self.BLOCK:
            self.out.append("\n")

    def handle_endtag(self, tag):
        if tag in ("style", "script", "head"):
            self.skip = max(0, self.skip - 1)
        elif tag in self.BLOCK:
            self.out.append("\n")

    def handle_data(self, data):
        if not self.skip:
            self.out.append(data)


def html_to_text(s):
    p = _Text()
    try:
        p.feed(s)
    except Exception:
        return re.sub(r"<[^>]+>", " ", s)
    return re.sub(r"\n{3,}", "\n\n", re.sub(r"[ \t]+", " ", "".join(p.out))).strip()


def body_text(msg):
    """Plain text of an email, plus the names of attachments we don't import."""
    plain, htm, files = None, None, []
    for part in msg.walk():
        if part.is_multipart():
            continue
        disp = (part.get_content_disposition() or "").lower()
        name = part.get_filename()
        ctype = part.get_content_type()
        if disp == "attachment" or (name and ctype not in ("text/plain", "text/html")):
            files.append(name or ctype)
            continue
        try:
            content = part.get_content()
        except Exception:
            payload = part.get_payload(decode=True) or b""
            content = payload.decode(part.get_content_charset() or "utf-8", "replace")
        if ctype == "text/plain" and plain is None:
            plain = content
        elif ctype == "text/html" and htm is None:
            htm = content
    text = plain if plain and plain.strip() else (html_to_text(htm) if htm else "")
    return text.replace("\r\n", "\n"), files


_QUOTE_STARTS = [
    re.compile(r"^-{2,}\s*Reply above this line", re.I),
    re.compile(r"^On .{4,200}wrote:\s*$", re.I | re.S),
    re.compile(r"^-{2,}\s*Original Message\s*-{2,}", re.I),
    re.compile(r"^_{8,}\s*$"),                                   # Outlook separator
    re.compile(r"^From:\s.+", re.I),
    re.compile(r"^Sent from my (iPhone|iPad|Android|mobile)", re.I),
]


def strip_quoted(text):
    """The new part of a reply: drop the quoted history below it."""
    lines = text.split("\n")
    out = []
    for i, line in enumerate(lines):
        s = line.strip()
        # "On <date>, <name> wrote:" is often wrapped over two lines
        two = (s + " " + lines[i + 1].strip()) if i + 1 < len(lines) else s
        if any(p.match(s) for p in _QUOTE_STARTS) or _QUOTE_STARTS[1].match(two):
            if out or i > 0:
                break
        if s.startswith(">"):
            continue
        out.append(line)
    return "\n".join(out).strip()


def clean_subject(s):
    s = TAG_RE.sub("", s or "")
    while True:
        n = re.sub(r"^\s*(re|fw|fwd|aw|sv|antw)\s*(\[\d+\])?\s*:\s*", "", s, flags=re.I)
        if n == s:
            break
        s = n
    return re.sub(r"\s+", " ", s).strip()


def is_automatic(msg, sender):
    auto = (msg.get("Auto-Submitted") or "no").strip().lower()
    if auto != "no":
        return "auto-submitted"
    if (msg.get("Precedence") or "").strip().lower() in ("bulk", "junk", "list", "auto_reply"):
        return "bulk/list"
    if msg.get("X-Autoreply") or msg.get("X-Autorespond") or msg.get("List-Id") or msg.get("List-Unsubscribe"):
        return "auto-reply or mailing list"
    local = sender.split("@")[0]
    if re.match(r"^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounce)", local):
        return "system sender"
    own = (setting("address") or "").lower()
    if own and sender == own:
        return "our own address"
    return ""


# ------------------------------------------------------------------ people
def _user_ctx(u):
    u = dict(u)
    u["perms"] = sorted(perms_for(u["role"]))
    u["team_ids"] = [r["team_id"] for r in db.q("SELECT team_id FROM team_members WHERE user_id=?", (u["id"],))]
    return u


def find_user(addr):
    u = db.one("SELECT * FROM users WHERE lower(email)=? AND disabled=0 ORDER BY id LIMIT 1", (addr,))
    return _user_ctx(u) if u else None


def _sender_allowed(addr):
    policy = setting("new_senders") or "create"
    if policy == "create":
        return True
    if policy == "domains":
        doms = [d.strip().lower().lstrip("@") for d in re.split(r"[,\s]+", setting("allowed_domains") or "") if d.strip()]
        return addr.split("@")[-1] in doms
    return False     # "known": only people who already have an account


def create_requester(addr, display):
    base = re.sub(r"[^a-z0-9._-]", "", addr.split("@")[0].lower())[:24] or "user"
    name, n = base, 1
    while db.one("SELECT id FROM users WHERE username=?", (name,)):
        n += 1
        name = f"{base}{n}"
    # A random password nobody knows: they use email, or an admin sets a password later.
    uid = db.ex("INSERT INTO users(username,full_name,email,password_hash,role,must_change,created,auth_source) "
                "VALUES(?,?,?,?,?,1,?,'email')",
                (name, (display or "").strip()[:100] or None, addr, hash_password(secrets.token_urlsafe(24)),
                 setting("new_sender_role") or "user", time.time()))
    db.audit("email", "requester_created", {"username": name, "email": addr})
    return _user_ctx(db.one("SELECT * FROM users WHERE id=?", (uid,)))


def _can_reply(user, t):
    from .security import can_see_ticket, has
    if t["user_id"] == user["id"]:
        return "user"
    if has(user, "ticket.update") and can_see_ticket(user, t):
        return "tech"
    return None


# ------------------------------------------------------------------ inbound
def _ticket_for_reply(msg):
    m = TAG_RE.search(msg.get("Subject") or "")
    if m:
        return int(m.group(1))
    refs = " ".join(filter(None, [msg.get("In-Reply-To"), msg.get("References")]))
    for mid in re.findall(r"<[^>]+>", refs):
        r = db.one("SELECT ticket_id FROM mail_log WHERE message_id=?", (mid,))
        if r:
            return r["ticket_id"]
    return None


def handle(raw):
    """Process one raw email. Returns a short description of what happened (for logs and tests)."""
    msg = email.message_from_bytes(raw, policy=email.policy.default)
    mid = (msg.get("Message-ID") or "").strip() or make_msgid()
    if db.one("SELECT id FROM mail_log WHERE message_id=?", (mid,)):
        return "duplicate"
    display, sender = parseaddr(str(msg.get("Reply-To") or msg.get("From") or ""))
    from_display, from_addr = parseaddr(str(msg.get("From") or ""))
    sender = (from_addr or sender).strip().lower()
    display = from_display or display
    subject = str(msg.get("Subject") or "").strip()
    if not sender or "@" not in sender:
        return _skip(mid, "", subject, "no sender address")
    why = is_automatic(msg, sender)
    if why:
        return _skip(mid, sender, subject, why)

    text, files = body_text(msg)
    user = find_user(sender)
    tid = _ticket_for_reply(msg)
    t = db.one("SELECT * FROM tickets WHERE id=?", (tid,)) if tid else None
    if t and user:
        role = _can_reply(user, t)
        if role:
            content = strip_quoted(text) or "(empty reply)"
            if files:
                content += "\n\n(Attachments not imported: " + ", ".join(files)[:500] + ")"
            db.add_message(t["id"], role, content[:20000], author=user["username"])
            _log(mid, t["id"], "in", sender, subject)
            if t["status"] in ("resolved", "closed") and role == "user":
                db.ex("UPDATE tickets SET status='triage' WHERE id=?", (t["id"],))
            if role == "user" or t["status"] not in ("resolved", "closed"):
                agent.schedule(t["id"], "email reply")
            db.audit(user["username"], "email_reply", {"ticket": t["id"]})
            return f"reply to #{t['id']} as {role}"
        # Not their ticket: fall through and open a new one for them.

    if not user:
        if not _sender_allowed(sender):
            return _skip(mid, sender, subject, "sender has no account (new senders not allowed)")
        user = create_requester(sender, display)
    recent = db.one("SELECT COUNT(*) n FROM mail_log WHERE sender=? AND direction='in' AND ticket_id IS NOT NULL AND created>?",
                    (sender, time.time() - 3600))["n"]
    if recent >= MAX_NEW_PER_SENDER_HOUR:
        return _skip(mid, sender, subject, "too many new tickets from this sender in the last hour")

    title = clean_subject(subject)[:200] or "Email request"
    desc = (text.strip() or "(no text)")[:20000]
    if files:
        desc += "\n\n(Attachments not imported: " + ", ".join(files)[:500] + ")"
    now = time.time()
    new_id = db.ex("INSERT INTO tickets(user_id,title,description,priority,status,source,created,updated) "
                   "VALUES(?,?,?,'normal','new','email',?,?)", (user["id"], title, desc, now, now))
    _log(mid, new_id, "in", sender, subject)
    db.audit(user["username"], "ticket_created", {"ticket": new_id, "via": "email"})
    if setting("notify") != "off":
        queue(new_id, "ack", f"We've received your request and opened ticket #{new_id}. Our AI assistant is "
                             "looking at it now and will reply here, usually within a few minutes.\n\n"
                             "You can reply to this email to add details.")
    agent.schedule(new_id, "new ticket (email)")
    return f"new ticket #{new_id}"


def _log(mid, tid, direction, sender, subject):
    db.ex("INSERT OR IGNORE INTO mail_log(message_id,ticket_id,direction,sender,subject,created) VALUES(?,?,?,?,?,?)",
          (mid, tid, direction, sender, (subject or "")[:300], time.time()))


def _skip(mid, sender, subject, why):
    _log(mid, None, "in", sender, subject)
    db.audit("email", "email_skipped", {"from": sender, "subject": (subject or "")[:200], "reason": why})
    return "skipped: " + why


def poll():
    """Read unread mail once. Returns a list of results."""
    if not _poll_lock.acquire(blocking=False):
        return []
    results = []
    try:
        m = imap_connect()
        try:
            typ, _ = m.select(setting("folder") or "INBOX")
            if typ != "OK":
                raise RuntimeError(f"cannot open folder {setting('folder') or 'INBOX'}")
            typ, data = m.uid("search", None, "UNSEEN")
            for uid in (data[0].split() if typ == "OK" and data and data[0] else [])[:50]:
                typ, sz = m.uid("fetch", uid, "(RFC822.SIZE)")
                size = int(re.search(rb"RFC822\.SIZE (\d+)", sz[0] if isinstance(sz[0], bytes) else sz[0][0]).group(1)) if typ == "OK" and sz and sz[0] else 0
                if size > MAX_BYTES:
                    db.audit("email", "email_skipped", {"uid": uid.decode(), "reason": f"too large ({size // 1048576} MB)"})
                    m.uid("store", uid, "+FLAGS", "(\\Seen)")
                    results.append("skipped: too large")
                    continue
                typ, parts = m.uid("fetch", uid, "(BODY.PEEK[])")
                raw = next((p[1] for p in parts if isinstance(p, tuple)), None) if typ == "OK" else None
                if raw is None:
                    continue
                try:
                    results.append(handle(raw))
                except Exception as e:
                    traceback.print_exc()
                    db.audit("email", "email_error", {"uid": uid.decode(), "error": str(e)[:300]})
                    results.append(f"error: {e}")
                m.uid("store", uid, "+FLAGS", "(\\Seen)")
        finally:
            try:
                m.logout()
            except Exception:
                pass
        db.set_setting("email_last_poll", f"{time.time():.0f}|ok|{len(results)} new")
    except Exception as e:
        db.set_setting("email_last_poll", f"{time.time():.0f}|error|{str(e)[:300]}")
        raise
    finally:
        _poll_lock.release()
    return results


# ------------------------------------------------------------------ outbound
def _build(to, subject, text, in_reply_to=None, references=None):
    msg = EmailMessage()
    addr = setting("address") or setting("username")
    msg["From"] = formataddr((setting("from_name") or db.get_setting("org_name"), addr))
    msg["To"] = to
    msg["Subject"] = subject
    msg["Message-ID"] = make_msgid(domain=(addr.split("@")[-1] if "@" in (addr or "") else None))
    msg["Auto-Submitted"] = "auto-generated"
    msg["X-Auto-Response-Suppress"] = "All"
    if in_reply_to:
        msg["In-Reply-To"] = in_reply_to
    if references:
        msg["References"] = references
    msg.set_content(text)
    return msg


def on_message(ticket_id, role, content, internal):
    """db.add_message hook: queue public AI and technician replies for the requester."""
    if internal or role not in ("ai", "tech") or not enabled():
        return
    queue(ticket_id, role, content)


def queue(ticket_id, kind, content):
    mode = setting("notify") or "email"
    if mode == "off":
        return
    t = db.one("SELECT t.id, t.source, u.email FROM tickets t JOIN users u ON u.id=t.user_id WHERE t.id=?", (ticket_id,))
    if not t or not t["email"]:
        return
    if mode == "email" and t["source"] != "email":
        return
    db.ex("INSERT INTO mail_outbox(ticket_id,kind,body,created,attempts) VALUES(?,?,?,?,0)",
          (ticket_id, kind, content[:20000], time.time()))
    _wake.set()


def send_pending():
    """Send queued updates, one email per ticket combining everything waiting for it."""
    now = time.time()
    rows = db.q("SELECT * FROM mail_outbox WHERE sent IS NULL AND attempts<8 AND next_try<=? ORDER BY id", (now,))
    by_ticket = {}
    for r in rows:
        by_ticket.setdefault(r["ticket_id"], []).append(r)
    if not by_ticket:
        return 0
    sent = 0
    s = None
    try:
        for tid, items in by_ticket.items():
            if now - items[-1]["created"] < BATCH_DELAY and items[0]["kind"] != "ack":
                continue    # more may be coming (the AI often posts twice in a row)
            t = db.one("SELECT t.*, u.email, u.full_name, u.username FROM tickets t JOIN users u ON u.id=t.user_id WHERE t.id=?", (tid,))
            ids = [i["id"] for i in items]
            if not t or not t["email"]:
                db.ex(f"UPDATE mail_outbox SET sent=?, error='no address' WHERE id IN ({','.join('?' * len(ids))})", (now, *ids))
                continue
            if s is None:
                s = smtp_connect()
            org = db.get_setting("org_name")
            parts = []
            for i in items:
                who = {"ai": "AI assistant", "tech": "IT team", "ack": org}.get(i["kind"], org)
                parts.append(f"{who}:\n{i['body'].strip()}")
            status = t["status"].replace("_", " ")
            text = (f"{REPLY_MARK}\n\n" + "\n\n".join(parts) +
                    f"\n\n---\nTicket #{tid}: {t['title']}\nStatus: {status}\n"
                    "Reply to this email to add to the ticket.")
            first = db.one("SELECT message_id FROM mail_log WHERE ticket_id=? ORDER BY id LIMIT 1", (tid,))
            refs = " ".join(r["message_id"] for r in db.q("SELECT message_id FROM mail_log WHERE ticket_id=? ORDER BY id DESC LIMIT 10", (tid,))[::-1])
            subject = f"[Ticket #{tid}] {t['title']}"
            if items[0]["kind"] != "ack":
                subject = "Re: " + subject
            msg = _build(t["email"], subject, text, in_reply_to=first["message_id"] if first else None, references=refs or None)
            try:
                s.send_message(msg)
            except Exception as e:
                db.ex(f"UPDATE mail_outbox SET attempts=attempts+1, error=?, next_try=? WHERE id IN ({','.join('?' * len(ids))})",
                      (str(e)[:300], now + 60 * 2 ** min(items[0]["attempts"], 6), *ids))
                continue
            _log(msg["Message-ID"], tid, "out", t["email"], subject)
            db.ex(f"UPDATE mail_outbox SET sent=?, error=NULL WHERE id IN ({','.join('?' * len(ids))})", (time.time(), *ids))
            sent += 1
    except Exception as e:
        # Couldn't reach the server at all: back off every waiting item.
        db.ex("UPDATE mail_outbox SET attempts=attempts+1, error=?, next_try=? WHERE sent IS NULL AND next_try<=?",
              (str(e)[:300], now + 120, now))
        db.set_setting("email_last_send", f"{time.time():.0f}|error|{str(e)[:300]}")
        return sent
    finally:
        if s is not None:
            try:
                s.quit()
            except Exception:
                pass
    db.set_setting("email_last_send", f"{time.time():.0f}|ok|{sent} sent")
    return sent


# ------------------------------------------------------------------ loop
def _loop():
    last_poll = 0
    while True:
        try:
            if enabled():
                interval = max(30, int(setting("poll_seconds") or 60))
                if time.time() - last_poll >= interval or _wake.is_set() and _wake_poll[0]:
                    last_poll = time.time()
                    _wake_poll[0] = False
                    try:
                        poll()
                    except Exception as e:
                        print(f"email poll failed: {e}", flush=True)
                send_pending()
        except Exception:
            traceback.print_exc()
        _wake.clear()
        _wake.wait(10)


_wake_poll = [False]


def poll_now():
    _wake_poll[0] = True
    _wake.set()


def start():
    global _started
    if _started:
        return
    _started = True
    db.message_hooks.append(on_message)
    threading.Thread(target=_loop, name="email", daemon=True).start()
