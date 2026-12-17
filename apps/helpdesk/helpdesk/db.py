"""SQLite storage. One short-lived connection per call keeps it safe across worker threads."""
import json
import os
import sqlite3
import time
from contextlib import contextmanager

from .config import DB_PATH

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, full_name TEXT, email TEXT,
  password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user',
  must_change INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0, created REAL);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires REAL NOT NULL);
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY, user_id INTEGER, title TEXT NOT NULL, description TEXT,
  status TEXT NOT NULL DEFAULT 'new', priority TEXT DEFAULT 'normal', host_id INTEGER,
  source TEXT DEFAULT 'portal', ai_busy INTEGER DEFAULT 0, summary TEXT,
  created REAL, updated REAL);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, ticket_id INTEGER NOT NULL, role TEXT NOT NULL,
  author TEXT, content TEXT NOT NULL, internal INTEGER DEFAULT 0, created REAL);
CREATE TABLE IF NOT EXISTS credentials (
  id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, kind TEXT NOT NULL DEFAULT 'password',
  username TEXT, secret_enc TEXT, enable_secret_enc TEXT, notes TEXT,
  created_by TEXT, created REAL, updated REAL);
CREATE TABLE IF NOT EXISTS hosts (
  id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, address TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'linux', port INTEGER, credential_id INTEGER,
  winrm_transport TEXT DEFAULT 'ntlm', winrm_https INTEGER DEFAULT 0,
  owner_user_id INTEGER, notes TEXT, created REAL);
CREATE TABLE IF NOT EXISTS actions (
  id INTEGER PRIMARY KEY, ticket_id INTEGER, host_id INTEGER, kind TEXT NOT NULL,
  command TEXT, reason TEXT, risk TEXT, status TEXT NOT NULL DEFAULT 'proposed',
  output TEXT, artifact TEXT, requested_by TEXT, approved_by TEXT,
  created REAL, finished REAL);
CREATE TABLE IF NOT EXISTS integrations (
  id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, base_url TEXT NOT NULL,
  credential_id INTEGER, token_enc TEXT, link_template TEXT, verify_tls INTEGER DEFAULT 1,
  webhook_key TEXT, enabled INTEGER DEFAULT 1, created REAL);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY, ts REAL, actor TEXT, event TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS roles (
  name TEXT PRIMARY KEY, label TEXT NOT NULL, description TEXT, permissions TEXT NOT NULL DEFAULT '[]',
  builtin INTEGER DEFAULT 0, sort INTEGER DEFAULT 100);
CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, description TEXT, categories TEXT DEFAULT '',
  email TEXT, created REAL);
CREATE TABLE IF NOT EXISTS fix_templates (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, family TEXT NOT NULL, description TEXT,
  command TEXT NOT NULL, params TEXT DEFAULT '[]', verify TEXT, rollback TEXT,
  auto INTEGER DEFAULT 0, enabled INTEGER DEFAULT 1, builtin INTEGER DEFAULT 0, created REAL,
  UNIQUE(name, family));
CREATE TABLE IF NOT EXISTS team_members (
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  is_lead INTEGER DEFAULT 0, PRIMARY KEY (team_id, user_id));
"""

# Columns added after the first release; init() adds any that an older database is missing.
SCHEMA += """
CREATE TABLE IF NOT EXISTS mail_log (
  id INTEGER PRIMARY KEY, message_id TEXT UNIQUE NOT NULL, ticket_id INTEGER, direction TEXT NOT NULL,
  sender TEXT, subject TEXT, created REAL);
CREATE INDEX IF NOT EXISTS mail_log_ticket ON mail_log(ticket_id);
CREATE INDEX IF NOT EXISTS mail_log_sender ON mail_log(sender, created);
CREATE TABLE IF NOT EXISTS mail_outbox (
  id INTEGER PRIMARY KEY, ticket_id INTEGER NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, created REAL,
  attempts INTEGER DEFAULT 0, next_try REAL DEFAULT 0, sent REAL, error TEXT);
"""

MIGRATIONS = {
    "users": {"title": "TEXT", "phone": "TEXT", "skills": "TEXT", "available": "INTEGER DEFAULT 1",
              "auth_source": "TEXT DEFAULT 'local'", "external_id": "TEXT"},
    "tickets": {"category": "TEXT", "team_id": "INTEGER", "assignee_id": "INTEGER", "alert_key": "TEXT",
                "ai_counted": "INTEGER DEFAULT 0"},
    "hosts": {"allow_auto_fix": "INTEGER DEFAULT 0"},
    "actions": {"verify": "TEXT"},
    "integrations": {"ca_pem": "TEXT"},
}

# Ticket categories the AI classifies into; teams pick which ones they handle.
CATEGORIES = {
    "account_access": "Accounts, passwords, permissions",
    "hardware": "PCs, laptops, peripherals",
    "software": "Applications and installs",
    "email": "Email and calendars",
    "printing": "Printers and scanning",
    "network": "Network, Wi-Fi, VPN, switches",
    "server": "Servers and services",
    "security": "Security incidents, malware, phishing",
    "monitoring_alert": "Alerts raised by monitoring",
    "other": "Anything else",
}

DEFAULT_SETTINGS = {
    "ollama_url": os.environ.get("HELPDESK_OLLAMA_URL", "http://127.0.0.1:11434"),
    "ollama_model": os.environ.get("HELPDESK_OLLAMA_MODEL", "qwen4:latest"),
    "ollama_temperature": "0.2",
    "ollama_think": "0",               # reasoning mode for models that support it (much slower)
    "ollama_timeout": "600",
    "ollama_concurrency": "1",         # requests sent to Ollama at once; the rest wait here, not in Ollama's queue
    "agent_max_rounds": "4",
    "auto_approve_read_only": "1",     # run allow-listed diagnostics without waiting
    "internet_search_enabled": "1",
    "searxng_url": "",                 # optional self-hosted search; falls back to DuckDuckGo
    "redact_before_search": "1",       # strip IPs / internal host names before searching the web
    "command_timeout": "120",
    "org_name": "IT Helpdesk",
    "auto_assign": "0",                # give routed tickets to the least-busy available team member
    # Monitoring alerts that should NOT open tickets (consumer devices that go offline all the time).
    "alert_ignore_device_types": "camera,tv,iot,console,mobile",       # WebMonitor device types
    "alert_ignore_patterns": r"\b(TV|Roku|Blink|camera)\b",   # one regex per line, matched case-insensitively
    # Editions / subscription
    "licence": "",
    "sponsor_feed_url": "https://treelinesoftware.ca/sponsors/feed.txt",   # signed sponsor cards (free edition)
    "auto_fix_enabled": "1",           # premium: let the AI run auto-approved fix templates on opted-in systems
    # Premium: single sign-on
    "ldap_enabled": "0", "ldap_url": "", "ldap_base_dn": "", "ldap_credential_id": "",
    "ldap_user_filter": "(&(objectClass=user)(sAMAccountName={username}))",
    "ldap_role_map": "",               # lines: <group DN or name>=<role>
    "ldap_default_role": "user",
    "oidc_enabled": "0", "oidc_name": "Microsoft", "oidc_issuer": "", "oidc_client_id": "",
    "oidc_credential_id": "", "oidc_role_map": "", "oidc_default_role": "user", "oidc_public_url": "",
    # Email: tickets from a mailbox (IMAP) and updates to requesters (SMTP)
    "email_enabled": "0", "email_address": "", "email_from_name": "", "email_username": "", "email_credential_id": "",
    "email_imap_host": "", "email_imap_port": "993", "email_imap_security": "ssl", "email_folder": "INBOX",
    "email_smtp_host": "", "email_smtp_port": "587", "email_smtp_security": "starttls", "email_smtp_auth": "1",
    "email_poll_seconds": "60",
    "email_new_senders": "create",     # create | domains | known
    "email_allowed_domains": "", "email_new_sender_role": "user",
    "email_notify": "email",           # email (tickets opened by email) | all (anyone with an address) | off
}


def connect():
    conn = sqlite3.connect(DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


@contextmanager
def tx():
    conn = connect()
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init():
    with tx() as c:
        c.execute("PRAGMA journal_mode=WAL")
        c.executescript(SCHEMA)
        for table, cols in MIGRATIONS.items():
            have = {r[1] for r in c.execute(f"PRAGMA table_info({table})")}
            for col, decl in cols.items():
                if col not in have:
                    c.execute(f"ALTER TABLE {table} ADD COLUMN {col} {decl}")
        for k, v in DEFAULT_SETTINGS.items():
            c.execute("INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)", (k, v))


def q(sql, args=()):
    with tx() as c:
        return [dict(r) for r in c.execute(sql, args).fetchall()]


def one(sql, args=()):
    rows = q(sql, args)
    return rows[0] if rows else None


def ex(sql, args=()):
    with tx() as c:
        cur = c.execute(sql, args)
        return cur.lastrowid


def get_setting(key):
    r = one("SELECT value FROM settings WHERE key=?", (key,))
    return r["value"] if r else DEFAULT_SETTINGS.get(key, "")


def settings():
    return {r["key"]: r["value"] for r in q("SELECT key,value FROM settings")}


def set_setting(key, value):
    ex("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
       (key, str(value)))


def audit(actor, event, detail=None):
    if detail is not None and not isinstance(detail, str):
        detail = json.dumps(detail, default=str)
    ex("INSERT INTO audit(ts,actor,event,detail) VALUES(?,?,?,?)", (time.time(), actor, event, detail))


message_hooks = []    # called as hook(ticket_id, role, content, internal) after each new message


def add_message(ticket_id, role, content, author=None, internal=0):
    ex("INSERT INTO messages(ticket_id,role,author,content,internal,created) VALUES(?,?,?,?,?,?)",
       (ticket_id, role, author, content, internal, time.time()))
    ex("UPDATE tickets SET updated=? WHERE id=?", (time.time(), ticket_id))
    for hook in message_hooks:
        try:
            hook(ticket_id, role, content, internal)
        except Exception as e:
            print(f"message hook failed: {e}", flush=True)
