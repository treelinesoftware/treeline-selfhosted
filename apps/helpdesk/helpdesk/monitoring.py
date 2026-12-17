"""Links to monitoring systems the admin has access to: pull alerts/metrics for the AI, deep-link
for humans, and accept alert webhooks that open tickets automatically."""
import json
import re
import time
from urllib.parse import quote

import httpx

from . import db
from .security import decrypt, get_credential

KINDS = {
    "webmonitor": "WebMonitor (sign in with a viewer account)",
    "zabbix": "Zabbix (JSON-RPC API token)",
    "prometheus": "Prometheus / Alertmanager",
    "grafana": "Grafana (service-account token)",
    "librenms": "LibreNMS (API token)",
    "uptime_kuma": "Uptime Kuma (/metrics with API key)",
    "checkmk": "Checkmk (automation user: 'user secret' as token)",
    "nagios": "Nagios / Icinga (statusjson / API)",
    "prtg": "PRTG (API passhash / token)",
    "generic": "Any HTTP/JSON endpoint (bearer token optional)",
}

DEFAULT_LINKS = {
    "webmonitor": "{base}/",
    "zabbix": "{base}/zabbix.php?action=search&search={host}",
    "prometheus": "{base}/graph?g0.expr=up%7Binstance%3D~%22{host}.*%22%7D",
    "grafana": "{base}/explore",
    "librenms": "{base}/devices/hostname={host}",
    "uptime_kuma": "{base}/dashboard",
    "checkmk": "{base}/check_mk/index.py?start_url=view.py%3Fview_name%3Dhost%26host%3D{host}",
    "nagios": "{base}/cgi-bin/status.cgi?host={host}",
    "prtg": "{base}/search.htm?searchtext={host}",
    "generic": "{base}",
}


def _token(integ):
    t = decrypt(integ.get("token_enc"))
    if t:
        return t
    cred = get_credential(integ.get("credential_id"))
    return cred["secret"] if cred else None


def link_for(integ, host_name=""):
    tpl = integ.get("link_template") or DEFAULT_LINKS.get(integ["kind"], "{base}")
    return tpl.replace("{base}", integ["base_url"].rstrip("/")).replace("{host}", quote(host_name or ""))


def _client(integ):
    verify = bool(integ.get("verify_tls", 1))
    if verify and integ.get("ca_pem"):
        import ssl
        verify = ssl.create_default_context(cadata=integ["ca_pem"])  # trust this monitor's self-signed cert
    return httpx.Client(timeout=20, verify=verify, follow_redirects=True)


def _webmonitor_login(c, integ, base):
    cred = get_credential(integ.get("credential_id"))
    if not cred or not cred.get("username"):
        raise ValueError("Pick a credential holding a WebMonitor viewer account (username + password)")
    page = c.get(base + "/login.php")
    m = re.search(r'name="csrf" value="([^"]+)"', page.text)
    if m:  # not already signed in
        c.post(base + "/login.php", data={"csrf": m.group(1), "username": cred["username"], "password": cred["secret"]})
    probe = c.get(base + "/api/alerts.php", params={"open": 1})
    if probe.status_code == 401:
        raise ValueError("WebMonitor sign-in failed - check the viewer account's username and password")
    probe.raise_for_status()
    return probe


_device_cache: dict[int, tuple[float, dict]] = {}


def webmonitor_devices(integ):
    """{ip or lower-case name: device type} from WebMonitor, cached for 10 minutes."""
    hit = _device_cache.get(integ["id"])
    if hit and hit[0] > time.time() - 600:
        return hit[1]
    base = integ["base_url"].rstrip("/")
    with _client(integ) as c:
        _webmonitor_login(c, integ, base)
        hosts = c.get(base + "/api/hosts.php").json()
    idx = {}
    for h in hosts:
        dev = str(h.get("device") or "").lower()
        if h.get("ip"):
            idx[str(h["ip"])] = dev
        if h.get("name"):
            idx[str(h["name"]).lower()] = dev
    _device_cache[integ["id"]] = (time.time(), idx)
    return idx


def ignore_reason(integ, ev):
    """Why a new alert should not open a ticket, or None."""
    from . import db
    text = f"{ev.get('title', '')}\n{ev.get('body', '')}"
    for line in (db.get_setting("alert_ignore_patterns") or "").splitlines():
        line = line.strip()
        if line:
            try:
                if re.search(line, text, re.I):
                    return f"matches ignore pattern {line!r}"
            except re.error:
                continue
    types = {t.strip().lower() for t in (db.get_setting("alert_ignore_device_types") or "").split(",") if t.strip()}
    if types and integ["kind"] == "webmonitor" and (ev.get("ip") or ev.get("hostname")):
        try:
            idx = webmonitor_devices(integ)
        except Exception:
            return None   # cannot tell: better an extra ticket than a missed outage
        dev = idx.get(ev.get("ip") or "") or idx.get((ev.get("hostname") or "").lower())
        if dev in types:
            return f"WebMonitor device type '{dev}' is on the ignore list"
    return None


def _webmonitor(c, integ, base, what, host):
    probe = _webmonitor_login(c, integ, base)
    if what.startswith("raw:"):
        return _fmt(c.get(base + "/" + what[4:].lstrip("/")).json())
    if what == "services":
        return _fmt(c.get(base + "/api/services.php").json())
    alerts = [{"severity": a.get("severity"), "type": a.get("typeLabel") or a.get("type"), "host": a.get("hostName"),
               # WebMonitor rewrites "(down since HH:MM)" on every check; it misled the AI into seeing a fresh
               # outage on alerts that are weeks old. Drop it and give the real start date instead.
               "ip": a.get("hostIp"), "message": re.sub(r"\s*\(down since [^)]*\)", "", str(a.get("message") or "")),
               "hostId": a.get("hostId"),
               "since": time.strftime("%Y-%m-%d %H:%M", time.localtime((a.get("startedAt") or 0) / 1000))}
              for a in probe.json().get("open", [])]
    rank = {"critical": 0, "warning": 1, "info": 2}
    alerts.sort(key=lambda a: (rank.get(a["severity"], 3), a["since"]))
    if not host and what != "host":
        lines = [f"{a['severity']:8s} | {a['type']} | open since {a['since']} | {a['message']}" for a in alerts[:80]]
        return (f"{len(alerts)} open WebMonitor alerts (most severe first). 'open since' is when each alert started; "
                f"most are long-standing, so compare dates before calling anything a new or wide outage. Now: "
                f"{time.strftime('%Y-%m-%d %H:%M')}\n" + "\n".join(lines))
    hosts = c.get(base + "/api/hosts.php").json()
    hl = (host or "").lower().strip()
    def fields(h):
        return [str(h.get(k) or "").lower() for k in ("name", "ip")] + [str((h.get("device") or {}).get(k) or "").lower()
                                                                       for k in ("hostname", "name", "mac")] if isinstance(h.get("device"), dict) else [str(h.get(k) or "").lower() for k in ("name", "ip")]
    match = [h for h in hosts if hl and hl in fields(h)] or [h for h in hosts if hl and any(hl in f for f in fields(h))]
    keep = ("id", "name", "ip", "status", "os", "lastMs", "lastSeenAt", "lastCheck", "services", "agent", "device", "muteReason", "parent")
    out = {"hosts": [{k: h.get(k) for k in keep if h.get(k) not in (None, "", [], {})} for h in match[:3]],
           "open_alerts": [a for a in alerts if a["hostId"] in {h.get("id") for h in match}]}
    for h in match[:1]:
        try:
            out["details"] = _fmt(c.get(base + "/api/host-details.php", params={"id": h["id"]}).json(), 2500)
        except Exception:
            pass
    if not match:
        out["note"] = f"No WebMonitor host matched '{host}'. {len(hosts)} hosts are monitored."
    return _fmt(out)


def query(integ, what="alerts", host=None):
    """Return a compact text summary for the AI. `what`: alerts | host | raw:<path or PromQL>."""
    kind, base, tok = integ["kind"], integ["base_url"].rstrip("/"), _token(integ)
    with _client(integ) as c:
        if kind == "webmonitor":
            return _webmonitor(c, integ, base, what, host)
        if kind == "zabbix":
            def rpc(method, params):
                h = {"Content-Type": "application/json-rpc"}
                if tok:
                    h["Authorization"] = f"Bearer {tok}"
                r = c.post(base + "/api_jsonrpc.php", headers=h,
                           json={"jsonrpc": "2.0", "method": method, "params": params, "id": 1})
                r.raise_for_status()
                return r.json().get("result", r.json().get("error"))
            params = {"output": ["name", "severity", "clock", "acknowledged"], "recent": True,
                      "sortfield": ["eventid"], "sortorder": "DESC", "limit": 50}
            if host:
                hosts = rpc("host.get", {"output": ["hostid", "host"], "search": {"host": host}})
                if isinstance(hosts, list) and hosts:
                    params["hostids"] = [h["hostid"] for h in hosts]
            return _fmt(rpc("problem.get", params))

        headers = {"Authorization": f"Bearer {tok}"} if tok and kind not in ("uptime_kuma", "librenms", "prtg") else {}
        if kind == "prometheus":
            if what.startswith("raw:"):
                r = c.get(base + "/api/v1/query", params={"query": what[4:]}, headers=headers)
            elif host:
                r = c.get(base + "/api/v1/query", params={"query": f'up{{instance=~"{re.escape(host)}.*"}}'}, headers=headers)
            else:
                r = c.get(base + "/api/v1/alerts", headers=headers)
            return _fmt(r.json())
        if kind == "grafana":
            r = c.get(base + "/api/alertmanager/grafana/api/v2/alerts", headers=headers)
            alerts = r.json()
            if host and isinstance(alerts, list):
                alerts = [a for a in alerts if host.lower() in json.dumps(a).lower()]
            return _fmt(alerts)
        if kind == "librenms":
            h = {"X-Auth-Token": tok or ""}
            path = f"/api/v0/devices/{quote(host)}" if host else "/api/v0/alerts?state=1"
            return _fmt(c.get(base + path, headers=h).json())
        if kind == "uptime_kuma":
            r = c.get(base + "/metrics", auth=("", tok or ""))
            lines = [l for l in r.text.splitlines() if l.startswith("monitor_status") and (not host or host in l)]
            return "\n".join(lines[:80]) or "(no monitor_status metrics)"
        if kind == "checkmk":
            r = c.get(base + "/check_mk/api/1.0/domain-types/service/collections/all",
                      params={"query": '{"op":"!=","left":"state","right":"0"}'} if not host else {"host_name": host},
                      headers={"Authorization": f"Bearer {tok}", "Accept": "application/json"})
            return _fmt(r.json())
        if kind == "nagios":
            r = c.get(base + "/cgi-bin/statusjson.cgi", params={"query": "servicelist", "hostname": host or "",
                                                                 "servicestatus": "warning critical unknown"}, headers=headers)
            return _fmt(r.json())
        if kind == "prtg":
            r = c.get(base + "/api/table.json", params={"content": "sensors", "filter_status": "5",
                                                         "columns": "device,sensor,status,message", "apitoken": tok or ""})
            return _fmt(r.json())
        # generic
        path = what[4:] if what.startswith("raw:") else ""
        r = c.get(base + path, headers=headers)
        try:
            return _fmt(r.json())
        except ValueError:
            return r.text[:6000]


def _fmt(obj, limit=6000):
    s = json.dumps(obj, indent=1, default=str)
    return s if len(s) <= limit else s[:limit] + "\n... (truncated)"


def test(integ):
    try:
        out = query(integ)
        return True, out[:1500]
    except Exception as e:
        return False, str(e)


PRIORITY = {"critical": "critical", "high": "high", "warning": "high", "info": "normal", "low": "low"}
WM_LINE = re.compile(r"^\s*(🔴|🟠|🔵|•|⏰ STILL OPEN:|✅ RESOLVED:)\s*(.+)$")
WM_SEV = {"🔴": "critical", "🟠": "high", "🔵": "low", "•": "normal"}


def _key(text):
    return re.sub(r"\s+", " ", re.sub(r"\d{1,2}:\d{2}(:\d{2})?", "", text)).strip().lower()[:300]


def parse_webhook(kind, payload):
    """Turn a webhook body into events: {event: open|reminder|resolved, title, body, host, priority, key}."""
    events = []
    if isinstance(payload, dict) and "alerts" in payload and isinstance(payload["alerts"], list):  # Alertmanager / Grafana
        for a in payload["alerts"]:
            labels, ann = a.get("labels", {}), a.get("annotations", {})
            name = labels.get("alertname") or payload.get("title") or "Monitoring alert"
            host = (labels.get("instance") or labels.get("host") or "").split(":")[0]
            title = f"[ALERT] {name}" + (f" on {host}" if host else "")
            events.append({"event": "resolved" if a.get("status") == "resolved" else "open", "title": title,
                           "body": (ann.get("description") or ann.get("summary") or "") + "\n\n" + _fmt(a, 3000),
                           "host": host, "priority": PRIORITY.get(labels.get("severity", ""), "high"), "key": _key(title)})
        return events
    if isinstance(payload, dict) and str(payload.get("title", "")).startswith("WebMonitor"):  # WebMonitor digest
        text = str(payload.get("text") or payload.get("content") or "")
        for line in text.splitlines():
            m = WM_LINE.match(line)
            if not m:
                continue
            mark, msg = m.group(1), m.group(2).strip()
            if mark.startswith("⏰"):
                events.append({"event": "reminder", "title": msg, "key": _key(msg)})
            elif mark.startswith("✅"):
                events.append({"event": "resolved", "title": msg, "key": _key(msg)})
            else:
                kind_label, _, detail = msg.partition(": ")
                # "name (10.1.2.3) is not responding" or, for hosts named by IP, "10.1.2.3 is not responding"
                who = re.match(r"^(.*?)\s*\((\d{1,3}(?:\.\d{1,3}){3})\)", detail or msg)
                bare = None if who else re.match(r"^(\d{1,3}(?:\.\d{1,3}){3})\b", detail or msg)
                ip = who.group(2) if who else (bare.group(1) if bare else "")
                events.append({"event": "open", "title": f"[ALERT] {msg}"[:200], "body": f"WebMonitor alert: {msg}",
                               "host": ip, "ip": ip, "hostname": who.group(1).strip() if who else ip,
                               "priority": WM_SEV.get(mark, "normal"), "key": _key(detail or msg)})
        if not events and payload.get("priority") in ("critical", "warning"):
            # e.g. a scheduled job that failed: one ticket for the whole message
            events.append({"event": "open", "title": f"[ALERT] {payload['title']}"[:200], "body": text, "host": "",
                           "priority": PRIORITY[payload["priority"]], "key": _key(payload["title"])})
        return events
    if isinstance(payload, dict):
        if payload.get("status") == "resolved":
            return []
        title = payload.get("subject") or payload.get("title") or payload.get("name") or "Monitoring alert"
        host = payload.get("host") or payload.get("hostname") or ""
        body = payload.get("message") or payload.get("body") or payload.get("text") or ""
        return [{"event": "open", "title": f"[ALERT] {title}", "body": f"{body}\n\n{_fmt(payload, 3000)}", "host": host,
                 "priority": PRIORITY.get(str(payload.get("priority", payload.get("severity", ""))).lower(), "high"),
                 "key": _key(str(title) + str(host))}]
    return [{"event": "open", "title": "[ALERT] Monitoring alert", "body": str(payload)[:3000], "host": "",
             "priority": "high", "key": _key(str(payload)[:200])}]
