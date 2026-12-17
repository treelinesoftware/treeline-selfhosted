"""Remote execution (SSH / WinRM / network-device CLI), log collection and built-in tests."""
import ipaddress
import re
import shlex
import socket
import subprocess
import time

import paramiko

from . import db
from .security import get_credential

HOST_KINDS = {
    "linux": "Linux / Unix server (SSH)",
    "windows": "Windows server or workstation (WinRM / PowerShell)",
    "cisco_ios": "Cisco IOS / IOS-XE switch or router (SSH CLI)",
    "cisco_nxos": "Cisco NX-OS switch (SSH CLI)",
    "aruba": "Aruba / HPE switch (SSH CLI)",
    "juniper": "Juniper JunOS (SSH CLI)",
    "generic_ssh_cli": "Other network device with an SSH CLI",
}
NETWORK_KINDS = {"cisco_ios", "cisco_nxos", "aruba", "juniper", "generic_ssh_cli"}

# ---------- what counts as read-only (may auto-run) ----------
# The AI's own claim is never trusted; a command must match one of these AND contain no chaining.
READ_ONLY_PATTERNS = {
    "linux": [r"(sudo )?(uptime|hostname|whoami|id|date|uname( -a)?|df( -h)?|free( -m| -h)?|lsblk|lscpu|ip (a|addr|r|route|link)( show)?|ss -[a-z]+|netstat -[a-z]+|ps( aux| -ef)?|top -bn1.*|vmstat.*|iostat.*|w|last( -n \d+)?|dmesg.*|cat /etc/(os-release|resolv.conf|hosts|fstab)|cat /proc/(meminfo|cpuinfo|loadavg|mdstat)|tail( -n \d+)? /var/log/\S+|head( -n \d+)? /var/log/\S+|journalctl\b.*|systemctl (status|is-active|is-enabled|list-units|--failed)\b.*|ping -c \d+ \S+|traceroute \S+|dig \S+.*|nslookup \S+|getent \S+ \S+|du -sh \S+|ls( -[a-zA-Z]+)? \S*|timedatectl( status)?|chronyc (tracking|sources)|lsof -i.*|mount|findmnt.*|cat /var/log/\S+|smartctl -[aHi] \S+)"],
    "windows": [r"(Get-[A-Za-z]+|Test-NetConnection|Test-Connection|Resolve-DnsName|ipconfig( /all)?|systeminfo|hostname|whoami|netstat -[a-z]+|tasklist|Get-WinEvent.*|Get-EventLog.*|query user|quser|w32tm /query.*|gpresult /r|nltest /dsgetdc:\S+|route print|arp -a)(\s.*)?"],
    "network": [r"(show|display|ping|traceroute) .+"],
}
SHELL_META = re.compile(r"[;&|`<>]|\$\(|\n")
WIN_META = re.compile(r"[;&`<>]|\$\(|\n")
WIN_CHANGE = re.compile(r"\b(Set|New|Remove|Stop|Restart|Start|Clear|Invoke|Disable|Enable|Install|Uninstall|Add|Rename|Move|Copy)-", re.I)
WINDOWS_PIPE_OK = re.compile(r"^(Select-Object|Select|Where-Object|Where|Sort-Object|Format-Table|Format-List|ft|fl|Measure-Object|Out-String)\b", re.I)


def family(kind):
    return "network" if kind in NETWORK_KINDS else kind


def is_read_only(kind, command):
    """True only for commands we can prove are diagnostics. Everything else needs human approval."""
    cmd = (command or "").strip()
    fam = family(kind)
    if not cmd:
        return False
    if fam == "windows":
        if WIN_META.search(cmd) or WIN_CHANGE.search(cmd):
            return False
        head, *pipes = [p.strip() for p in cmd.split("|")]
        if any(not WINDOWS_PIPE_OK.match(p) for p in pipes):
            return False
        cmd = head
    elif SHELL_META.search(cmd):
        return False
    return any(re.fullmatch(p, cmd, re.I) for p in READ_ONLY_PATTERNS.get(fam, []))


# ---------- log collection presets ----------
LOG_PRESETS = {
    "linux": [
        ("system journal (last 400, warnings+)", "journalctl -p warning -n 400 --no-pager"),
        ("failed units", "systemctl --failed --no-pager"),
        ("kernel ring buffer", "dmesg -T | tail -n 200"),
        ("syslog tail", "tail -n 300 /var/log/syslog 2>/dev/null || tail -n 300 /var/log/messages"),
        ("auth log tail", "tail -n 150 /var/log/auth.log 2>/dev/null || tail -n 150 /var/log/secure"),
        ("disk / memory / load", "df -h; free -m; uptime"),
    ],
    "windows": [
        ("System errors/warnings (24h)",
         "Get-WinEvent -FilterHashtable @{LogName='System';Level=1,2,3;StartTime=(Get-Date).AddDays(-1)} -MaxEvents 200 | Format-List TimeCreated,Id,ProviderName,LevelDisplayName,Message | Out-String -Width 300"),
        ("Application errors (24h)",
         "Get-WinEvent -FilterHashtable @{LogName='Application';Level=1,2;StartTime=(Get-Date).AddDays(-1)} -MaxEvents 200 | Format-List TimeCreated,Id,ProviderName,Message | Out-String -Width 300"),
        ("Stopped automatic services",
         "Get-CimInstance Win32_Service | Where-Object {$_.StartMode -eq 'Auto' -and $_.State -ne 'Running'} | Format-Table Name,State,StartMode -AutoSize | Out-String"),
        ("Disk / memory / uptime",
         "Get-PSDrive -PSProvider FileSystem | Format-Table -AutoSize | Out-String; Get-CimInstance Win32_OperatingSystem | Format-List LastBootUpTime,FreePhysicalMemory,TotalVisibleMemorySize | Out-String"),
    ],
    "network": [
        ("logging buffer", "show logging"),
        ("interface status", "show interfaces status"),
        ("interface errors", "show interfaces counters errors"),
        ("version / uptime", "show version"),
        ("spanning tree summary", "show spanning-tree summary"),
    ],
}


def _clean_target(t):
    t = (t or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9.\-:]{1,253}", t):
        raise ValueError("Target must be a host name or IP address")
    return t


# ---------- executors ----------
class ExecError(Exception):
    pass


def _ssh_client(host, cred):
    cli = paramiko.SSHClient()
    cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())  # first-use trust; pin keys in production
    kwargs = dict(hostname=host["address"], port=host["port"] or 22, username=cred["username"],
                  timeout=15, allow_agent=False, look_for_keys=False)
    if cred["kind"] == "ssh_key":
        import io
        key = None
        for cls in (paramiko.Ed25519Key, paramiko.RSAKey, paramiko.ECDSAKey):
            try:
                key = cls.from_private_key(io.StringIO(cred["secret"]), password=cred.get("enable_secret"))
                break
            except Exception:
                continue
        if key is None:
            raise ExecError("Could not load the SSH private key")
        kwargs["pkey"] = key
    else:
        kwargs["password"] = cred["secret"]
    cli.connect(**kwargs)
    return cli


def run_ssh(host, cred, command, timeout):
    cli = _ssh_client(host, cred)
    try:
        use_sudo_pw = command.lstrip().startswith("sudo ") and cred["kind"] == "password"
        if use_sudo_pw:
            command = "sudo -S -p '' " + command.lstrip()[5:]
        stdin, stdout, stderr = cli.exec_command(command, timeout=timeout)
        if use_sudo_pw:
            stdin.write(cred["secret"] + "\n")
            stdin.flush()
        out = stdout.read().decode(errors="replace")
        err = stderr.read().decode(errors="replace")
        rc = stdout.channel.recv_exit_status()
        return rc, out + (("\n[stderr]\n" + err) if err.strip() else "")
    finally:
        cli.close()


def run_winrm(host, cred, command, timeout):
    import winrm
    scheme = "https" if host.get("winrm_https") else "http"
    port = host["port"] or (5986 if scheme == "https" else 5985)
    sess = winrm.Session(f"{scheme}://{host['address']}:{port}/wsman",
                         auth=(cred["username"], cred["secret"]),
                         transport=host.get("winrm_transport") or "ntlm",
                         server_cert_validation="ignore",
                         operation_timeout_sec=min(timeout, 60), read_timeout_sec=min(timeout, 60) + 10)
    r = sess.run_ps(command)
    out = r.std_out.decode(errors="replace")
    err = r.std_err.decode(errors="replace")
    if "#< CLIXML" in err:
        err = re.sub(r"<[^>]+>", " ", err).replace("_x000D__x000A_", "\n")
    return r.status_code, out + (("\n[stderr]\n" + err) if err.strip() else "")


def run_network(host, cred, command, timeout):
    """Interactive CLI session. Multi-line commands are sent line by line (e.g. a config block)."""
    cli = _ssh_client(host, cred)
    try:
        ch = cli.invoke_shell(width=250, height=1000)
        ch.settimeout(2)

        def read_for(seconds):
            buf, end = "", time.time() + seconds
            while time.time() < end:
                if ch.recv_ready():
                    buf += ch.recv(65535).decode(errors="replace")
                    end = max(end, time.time() + 1.0)
                else:
                    time.sleep(0.2)
            return buf

        out = read_for(2)
        if host["kind"] in ("cisco_ios", "cisco_nxos", "generic_ssh_cli") and out.rstrip().endswith(">") and cred.get("enable_secret"):
            ch.send("enable\n")
            read_for(1)
            ch.send(cred["enable_secret"] + "\n")
            read_for(1)
        pager = {"juniper": "set cli screen-length 0", "aruba": "no page"}.get(host["kind"], "terminal length 0")
        ch.send(pager + "\n")
        read_for(1)
        out = ""
        deadline = time.time() + timeout
        for line in command.splitlines():
            if not line.strip():
                continue
            ch.send(line + "\n")
            out += read_for(min(8, max(1, deadline - time.time())))
        return 0, out
    finally:
        cli.close()


def execute_on_host(host_id, command):
    host = db.one("SELECT * FROM hosts WHERE id=?", (host_id,))
    if not host:
        raise ExecError("Unknown host")
    cred = get_credential(host["credential_id"])
    if not cred:
        raise ExecError(f"No credential assigned to host {host['name']}. An admin must add one in the console.")
    timeout = int(db.get_setting("command_timeout") or 120)
    fam = family(host["kind"])
    if fam == "linux":
        return run_ssh(host, cred, command, timeout)
    if fam == "windows":
        return run_winrm(host, cred, command, timeout)
    return run_network(host, cred, command, timeout)


# ---------- built-in tests run FROM the helpdesk server ----------
def _run(args, timeout=60):
    try:
        p = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
        return p.returncode, (p.stdout + p.stderr).strip()
    except FileNotFoundError:
        return 127, f"{args[0]} is not installed on the helpdesk server"
    except subprocess.TimeoutExpired:
        return 124, "timed out"


def test_ping(target, **_):
    return _run(["ping", "-c", "4", "-W", "2", _clean_target(target)], 30)


def test_traceroute(target, **_):
    return _run(["traceroute", "-m", "20", "-w", "2", _clean_target(target)], 90)


def test_dns(target, **_):
    t = _clean_target(target)
    try:
        infos = socket.getaddrinfo(t, None)
        addrs = sorted({i[4][0] for i in infos})
        out = f"{t} resolves to: {', '.join(addrs)}"
        try:
            ipaddress.ip_address(t)
            out += f"\nreverse: {socket.gethostbyaddr(t)[0]}"
        except (ValueError, OSError):
            pass
        return 0, out
    except OSError as e:
        return 1, f"DNS lookup failed for {t}: {e}"


def test_tcp(target, port=None, **_):
    t = _clean_target(target)
    port = int(port or 0)
    if not 0 < port < 65536:
        return 2, "A TCP port (1-65535) is required"
    start = time.time()
    try:
        with socket.create_connection((t, port), timeout=5):
            return 0, f"TCP {t}:{port} open ({(time.time() - start) * 1000:.0f} ms)"
    except OSError as e:
        return 1, f"TCP {t}:{port} failed: {e}"


def test_http(target, **_):
    import httpx
    url = target.strip()
    if not re.match(r"^https?://", url):
        url = "http://" + _clean_target(url)
    try:
        start = time.time()
        r = httpx.get(url, timeout=10, follow_redirects=True, verify=False)
        cert = ""
        return 0, f"{url} -> HTTP {r.status_code} in {(time.time() - start) * 1000:.0f} ms, {len(r.content)} bytes{cert}"
    except Exception as e:
        return 1, f"{url} failed: {e}"


TESTS = {
    "ping": (test_ping, "ICMP ping from the helpdesk server"),
    "traceroute": (test_traceroute, "Trace the network path"),
    "dns": (test_dns, "Resolve a name / reverse-lookup an IP"),
    "tcp": (test_tcp, "Check a TCP port is reachable (needs port)"),
    "http": (test_http, "Fetch a URL and report status/latency"),
}


def run_test(name, target, port=None):
    fn = TESTS.get(name)
    if not fn:
        return 2, f"Unknown test '{name}'. Available: {', '.join(TESTS)}"
    return fn[0](target=target, port=port)


def shell_quote(s):
    return shlex.quote(s)
