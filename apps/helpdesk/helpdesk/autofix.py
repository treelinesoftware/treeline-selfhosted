"""AI auto-fix (premium): fix templates the AI can use by name.

A template is a fixed command with a few strictly validated parameters, so the AI can only fill in a service
name or a port - never write its own command. A template runs WITHOUT approval only when all of these hold:
  * the licence includes `auto_fix` and Settings -> auto_fix_enabled is on,
  * the template is marked "auto" by an admin,
  * the target system is opted in ("Allow AI auto-fix" on the system).
Otherwise it goes to the approval queue like any other change. Every run is audited and followed by the
template's verify command.
"""
import json
import re
import time

from . import db, licence

BUILTIN = [
    # name, family, description, command, params, verify, rollback
    ("restart_service", "linux", "Restart a systemd service that has stopped or hung",
     "sudo systemctl restart {service}", [{"name": "service", "pattern": r"[A-Za-z0-9@._-]{1,80}"}],
     "systemctl is-active {service}", ""),
    ("vacuum_journal", "linux", "Free disk space by shrinking the systemd journal to 500 MB",
     "sudo journalctl --vacuum-size=500M", [], "df -h /var", ""),
    ("clean_package_cache", "linux", "Free disk space by clearing the package manager cache",
     "sudo dnf clean all 2>/dev/null || sudo apt-get clean", [], "df -h /", ""),
    ("restart_service", "windows", "Restart a Windows service that has stopped or hung",
     "Restart-Service -Name '{service}' -Force; Get-Service -Name '{service}' | Format-List Name,Status",
     [{"name": "service", "pattern": r"[A-Za-z0-9 ._-]{1,80}"}], "Get-Service -Name '{service}'", ""),
    ("clear_print_queue", "windows", "Clear stuck print jobs and restart the Print Spooler",
     "Stop-Service Spooler -Force; Remove-Item \"$env:SystemRoot\\System32\\spool\\PRINTERS\\*\" -Force -ErrorAction SilentlyContinue; "
     "Start-Service Spooler; Get-Service Spooler | Format-List Name,Status", [], "Get-Service Spooler", ""),
    ("flush_dns", "windows", "Flush the DNS client cache and re-register DNS",
     "Clear-DnsClientCache; ipconfig /registerdns", [], "Resolve-DnsName -Name $env:USERDNSDOMAIN -ErrorAction SilentlyContinue", ""),
    ("clear_temp", "windows", "Free disk space by deleting temporary files",
     "Remove-Item \"$env:TEMP\\*\" -Recurse -Force -ErrorAction SilentlyContinue; "
     "Remove-Item \"$env:SystemRoot\\Temp\\*\" -Recurse -Force -ErrorAction SilentlyContinue; "
     "Get-PSDrive C | Format-List Used,Free", [], "Get-PSDrive C", ""),
    ("bounce_port", "network", "Shut and re-enable a switch port (Cisco-style CLI)",
     "configure terminal\ninterface {port}\nshutdown\nno shutdown\nend",
     [{"name": "port", "pattern": r"[A-Za-z]{2,20}[0-9]{1,3}(/[0-9]{1,3}){0,3}"}], "show interfaces {port} status",
     "configure terminal\ninterface {port}\nno shutdown\nend"),
]


def seed():
    for name, fam, desc, cmd, params, verify, rollback in BUILTIN:
        if not db.one("SELECT id FROM fix_templates WHERE name=? AND family=?", (name, fam)):
            db.ex("INSERT OR IGNORE INTO fix_templates(name,family,description,command,params,verify,rollback,auto,enabled,builtin,created) "
                  "VALUES(?,?,?,?,?,?,?,0,1,1,?)", (name, fam, desc, cmd, json.dumps(params), verify, rollback, time.time()))


def templates(enabled_only=True):
    rows = db.q("SELECT * FROM fix_templates" + (" WHERE enabled=1" if enabled_only else "") + " ORDER BY family, name")
    for r in rows:
        r["params"] = json.loads(r["params"] or "[]")
    return rows


def for_prompt():
    rows = templates()
    if not rows:
        return " (none)"
    return "\n".join(f" - {r['name']} [{r['family']}] params: {', '.join(p['name'] for p in r['params']) or 'none'} - {r['description']}"
                     for r in rows)


def render(tpl, params):
    """Fill a template; every parameter must fully match its pattern (no shell metacharacters can get in)."""
    params = params or {}
    out = {}
    for p in tpl["params"]:
        v = str(params.get(p["name"], "")).strip()
        if not re.fullmatch(p["pattern"], v):
            raise ValueError(f"Parameter {p['name']}={v!r} is not allowed for {tpl['name']}")
        out[p["name"]] = v
    fill = lambda s: re.sub(r"\{(\w+)\}", lambda m: out.get(m.group(1), m.group(0)), s or "")
    return fill(tpl["command"]), fill(tpl.get("verify"))


def family_of(kind):
    from .executors import family
    return family(kind)


def find(name, host_kind):
    fam = family_of(host_kind)
    t = db.one("SELECT * FROM fix_templates WHERE enabled=1 AND family=? AND name=?", (fam, name))
    if t:
        t["params"] = json.loads(t["params"] or "[]")
    return t


def may_auto_run(tpl, host):
    return (licence.has("auto_fix") and db.get_setting("auto_fix_enabled") == "1"
            and bool(tpl["auto"]) and bool(host.get("allow_auto_fix")))
