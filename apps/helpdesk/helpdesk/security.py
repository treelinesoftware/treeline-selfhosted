"""Password hashing, sessions, role checks and the encrypted credential vault."""
import base64
import hashlib
import hmac
import os
import secrets
import time

from cryptography.fernet import Fernet
from fastapi import Depends, HTTPException, Request

from . import db
from .config import INITIAL_ADMIN_FILE, SESSION_HOURS, VAULT_KEY_PATH

import json

# ---------- staff & roles framework ----------
PERMISSIONS = {
    "ticket.view_team": "See tickets for their teams, tickets assigned to them, and tickets not yet routed",
    "ticket.view_all": "See every ticket",
    "ticket.update": "Reply as staff, add internal notes, change status/priority, take tickets",
    "ticket.assign": "Assign tickets to any team or person",
    "action.diagnose": "Run read-only diagnostics, collect logs and run network tests",
    "action.approve": "Approve, edit or reject AI-proposed changes and run change commands",
    "kb.write": "Generate knowledge-base articles from tickets",
    "tools.use": "Use the web search and network test tools",
    "monitoring.view": "See linked monitoring systems and query them",
    "monitoring.manage": "Link and configure monitoring systems",
    "hosts.manage": "Add and edit managed systems",
    "credentials.manage": "Add, rotate and delete credentials in the vault",
    "staff.manage": "Manage people, teams and roles",
    "settings.manage": "Change AI, automation and safety settings",
    "audit.view": "Read the audit log",
}
_WORK = ["ticket.update", "action.diagnose", "tools.use", "monitoring.view"]
BUILTIN_ROLES = [  # name, label, description, permissions
    ("user", "Requester", "Staff member who opens requests. Sees only their own tickets.", []),
    ("tech_l1", "Level 1 - Service desk", "First contact. Triages, gathers information and runs diagnostics; cannot approve changes.",
     ["ticket.view_team", *_WORK]),
    ("tech", "Level 2 - Technician", "Resolves most issues. Can approve and run fixes on systems.",
     ["ticket.view_team", "ticket.assign", "action.approve", "kb.write", *_WORK]),
    ("engineer", "Level 3 - Engineer", "Escalation point for servers, network and complex problems. Maintains the system inventory.",
     ["ticket.view_all", "ticket.assign", "action.approve", "kb.write", "hosts.manage", *_WORK]),
    ("lead", "Team lead", "Runs a team's queue: assigns work, approves changes, reviews the audit log.",
     ["ticket.view_all", "ticket.assign", "action.approve", "kb.write", "audit.view", *_WORK]),
    ("manager", "Helpdesk manager", "Owns the service: staff, teams, roles and reporting. Does not run changes by default.",
     ["ticket.view_all", "ticket.update", "ticket.assign", "kb.write", "tools.use", "monitoring.view",
      "staff.manage", "audit.view"]),
    ("admin", "Administrator", "Full control, including credentials, monitoring links and settings.", list(PERMISSIONS)),
]
ROLES = tuple(r[0] for r in BUILTIN_ROLES)


def seed_roles():
    for i, (name, label, desc, perms) in enumerate(BUILTIN_ROLES):
        db.ex("INSERT OR IGNORE INTO roles(name,label,description,permissions,builtin,sort) VALUES(?,?,?,?,1,?)",
              (name, label, desc, json.dumps(perms), i * 10))


def perms_for(role_name):
    if role_name == "admin":
        return set(PERMISSIONS)   # admin always has everything, even after new permissions are added
    r = db.one("SELECT permissions FROM roles WHERE name=?", (role_name,))
    return set(json.loads(r["permissions"])) if r else set()


def role_names():
    return [r["name"] for r in db.q("SELECT name FROM roles")]


# ---------- passwords ----------
def hash_password(pw: str) -> str:
    salt = os.urandom(16)
    dk = hashlib.scrypt(pw.encode(), salt=salt, n=2**14, r=8, p=1, dklen=32)
    return "scrypt$" + base64.b64encode(salt).decode() + "$" + base64.b64encode(dk).decode()


def verify_password(pw: str, stored: str) -> bool:
    try:
        _, s, h = stored.split("$")
        dk = hashlib.scrypt(pw.encode(), salt=base64.b64decode(s), n=2**14, r=8, p=1, dklen=32)
        return hmac.compare_digest(dk, base64.b64decode(h))
    except Exception:
        return False


def password_problem(pw: str):
    if len(pw) < 12:
        return "Password must be at least 12 characters."
    classes = sum(any(f(c) for c in pw) for f in (str.islower, str.isupper, str.isdigit,
                                                    lambda c: not c.isalnum()))
    if classes < 3:
        return "Use at least three of: lower case, upper case, digits, symbols."
    return None


# ---------- vault ----------
def _fernet() -> Fernet:
    if not VAULT_KEY_PATH.exists():
        VAULT_KEY_PATH.write_bytes(Fernet.generate_key())
        os.chmod(VAULT_KEY_PATH, 0o600)
    return Fernet(VAULT_KEY_PATH.read_bytes())


def encrypt(s):
    if s in (None, ""):
        return None
    return _fernet().encrypt(s.encode()).decode()


def decrypt(s):
    if not s:
        return None
    return _fernet().decrypt(s.encode()).decode()


def get_credential(cred_id):
    """Decrypted credential for internal use by executors only. Never return this to the browser."""
    if not cred_id:
        return None
    c = db.one("SELECT * FROM credentials WHERE id=?", (cred_id,))
    if not c:
        return None
    return {"id": c["id"], "name": c["name"], "kind": c["kind"], "username": c["username"],
            "secret": decrypt(c["secret_enc"]), "enable_secret": decrypt(c["enable_secret_enc"])}


# ---------- bootstrap ----------
def bootstrap_admin():
    if db.one("SELECT id FROM users LIMIT 1"):
        return None
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
    pw = "-".join("".join(secrets.choice(alphabet) for _ in range(5)) for _ in range(4)) + "!9"
    db.ex("INSERT INTO users(username,full_name,password_hash,role,must_change,created) VALUES(?,?,?,?,1,?)",
          ("hdadmin", "Helpdesk Administrator", hash_password(pw), "admin", time.time()))
    INITIAL_ADMIN_FILE.write_text(
        "Initial helpdesk admin login (you must change it at first sign-in, then delete this file)\n"
        f"username: hdadmin\npassword: {pw}\n")
    os.chmod(INITIAL_ADMIN_FILE, 0o600)
    db.audit("system", "bootstrap_admin", "created hdadmin")
    return INITIAL_ADMIN_FILE


# ---------- sessions ----------
def create_session(user_id) -> str:
    token = secrets.token_urlsafe(32)
    db.ex("DELETE FROM sessions WHERE expires<?", (time.time(),))
    db.ex("INSERT INTO sessions(token,user_id,expires) VALUES(?,?,?)",
          (token, user_id, time.time() + SESSION_HOURS * 3600))
    return token


def current_user(request: Request):
    token = request.cookies.get("hd_session")
    if not token:
        raise HTTPException(401, "Not signed in")
    row = db.one("SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id "
                 "WHERE s.token=? AND s.expires>? AND u.disabled=0", (token, time.time()))
    if not row:
        raise HTTPException(401, "Session expired")
    row.pop("password_hash", None)
    row["perms"] = sorted(perms_for(row["role"]))
    row["team_ids"] = [r["team_id"] for r in db.q("SELECT team_id FROM team_members WHERE user_id=?", (row["id"],))]
    return row


def need(*perms, any_of=False):
    """FastAPI dependency: the signed-in user must hold the permission(s)."""
    def dep(user=Depends(current_user)):
        if user["must_change"]:
            raise HTTPException(403, "Change your password first")
        have = set(user["perms"])
        ok = any(p in have for p in perms) if any_of else all(p in have for p in perms)
        if not ok:
            raise HTTPException(403, "Your role does not allow this")
        return user
    return dep


def has(user, perm):
    return perm in user["perms"]


def is_staff(user):
    return has(user, "ticket.view_all") or has(user, "ticket.view_team")


def can_see_ticket(user, t):
    if t["user_id"] == user["id"] or has(user, "ticket.view_all"):
        return True
    if has(user, "ticket.view_team"):
        return t["assignee_id"] == user["id"] or t["team_id"] is None or t["team_id"] in user["team_ids"]
    return False


def ticket_scope_sql(user):
    """SQL fragment + args limiting a ticket query (alias t) to what the user may see."""
    if has(user, "ticket.view_all"):
        return "1=1", []
    if has(user, "ticket.view_team"):
        ids = user["team_ids"] or [-1]
        return (f"(t.user_id=? OR t.assignee_id=? OR t.team_id IS NULL OR t.team_id IN ({','.join('?' * len(ids))}))",
                [user["id"], user["id"], *ids])
    return "t.user_id=?", [user["id"]]
