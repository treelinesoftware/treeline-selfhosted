"""Single sign-on (premium, licence feature `sso`): Active Directory / LDAP and OpenID Connect
(Microsoft Entra ID, Google, or any OIDC provider).

Directory accounts are created/updated locally on first sign-in (auth_source ldap/oidc) with a role taken from
group membership via a role map. Roles never come from the directory unless mapped explicitly, and nobody is
made an administrator unless the map says so. Local accounts (hdadmin, break-glass) keep working.
"""
import base64
import hashlib
import secrets
import threading
import time

import httpx

from . import db, licence
from .security import get_credential, hash_password, role_names

ROLE_ORDER = ["user", "tech_l1", "tech", "engineer", "lead", "manager", "admin"]


def _rank(role):
    return ROLE_ORDER.index(role) if role in ROLE_ORDER else 1  # custom roles rank just above requester


def map_role(groups, map_setting, default_setting):
    """Highest role whose map line matches one of the groups (full DN, CN, id or name; case-insensitive)."""
    names = set()
    for g in groups or []:
        g = str(g)
        names.add(g.lower())
        if g.upper().startswith("CN="):
            names.add(g.split(",")[0][3:].lower())
    best = None
    valid = set(role_names())
    for line in (db.get_setting(map_setting) or "").splitlines():
        if "=" not in line:
            continue
        group, _, role = line.rpartition("=")
        group, role = group.strip().lower(), role.strip()
        if role in valid and (group in names or (group.startswith("cn=") and group.split(",")[0][3:] in names)):
            if best is None or _rank(role) > _rank(best):
                best = role
    default = db.get_setting(default_setting) or "user"
    return best or (default if default in valid and default != "admin" else "user")


def upsert_user(source, external_id, username, full_name, email, role):
    """Create or refresh a directory user. Returns the user row, or None if the local account is disabled."""
    u = db.one("SELECT * FROM users WHERE auth_source=? AND external_id=?", (source, external_id)) or \
        db.one("SELECT * FROM users WHERE lower(username)=lower(?) AND auth_source=?", (username, source))
    if u:
        if u["disabled"]:
            return None
        if u["role"] != role and licence.role_is_staff(role) and not licence.role_is_staff(u["role"]):
            licence.check("staff")
        db.ex("UPDATE users SET full_name=?, email=?, role=?, external_id=? WHERE id=?",
              (full_name or u["full_name"], email or u["email"], role, external_id, u["id"]))
        if u["role"] != role:
            db.audit(f"{source}-sync", "user_updated", {"username": u["username"], "role": role, "from": u["role"]})
        return db.one("SELECT * FROM users WHERE id=?", (u["id"],))
    if db.one("SELECT id FROM users WHERE lower(username)=lower(?)", (username,)):
        username = f"{username}.{source}"   # never take over an existing local account
    if licence.role_is_staff(role):
        licence.check("staff")
    uid = db.ex("INSERT INTO users(username,full_name,email,password_hash,role,must_change,created,auth_source,external_id) "
                "VALUES(?,?,?,?,?,0,?,?,?)", (username, full_name, email, hash_password(secrets.token_urlsafe(32)),
                                              role, time.time(), source, external_id))
    db.audit(f"{source}-sync", "user_added", {"username": username, "role": role})
    return db.one("SELECT * FROM users WHERE id=?", (uid,))


def config():
    on = licence.has("sso")
    return {"ldap": on and db.get_setting("ldap_enabled") == "1",
            "oidc": on and db.get_setting("oidc_enabled") == "1" and bool(db.get_setting("oidc_issuer")),
            "oidc_name": db.get_setting("oidc_name") or "single sign-on"}


# ---------------------------------------------------------------- LDAP / Active Directory
def ldap_login(username, password):
    """Bind as the service account, find the user, bind as the user. Returns user row or None."""
    if not config()["ldap"] or not password:
        return None
    from ldap3 import ALL_ATTRIBUTES, SUBTREE, Connection, Server
    from ldap3.utils.conv import escape_filter_chars
    svc = get_credential(int(db.get_setting("ldap_credential_id") or 0))
    if not svc:
        raise ValueError("LDAP is on but no service account credential is set")
    server = Server(db.get_setting("ldap_url"), connect_timeout=8)
    with Connection(server, user=svc["username"], password=svc["secret"], auto_bind=True, receive_timeout=10) as c:
        flt = db.get_setting("ldap_user_filter").replace("{username}", escape_filter_chars(username))
        c.search(db.get_setting("ldap_base_dn"), flt, SUBTREE,
                 attributes=["distinguishedName", "displayName", "mail", "memberOf", "objectGUID", "userAccountControl"])
        if len(c.entries) != 1:
            return None
        e = c.entries[0]
        dn = e.entry_dn
        uac = int(e.userAccountControl.value or 0) if "userAccountControl" in e else 0
        if uac & 2:   # ACCOUNTDISABLE
            return None
        groups = [str(g) for g in (e.memberOf.values if "memberOf" in e else [])]
        guid = str(e.objectGUID.value) if "objectGUID" in e else dn
        name = str(e.displayName.value) if "displayName" in e and e.displayName.value else username
        mail = str(e.mail.value) if "mail" in e and e.mail.value else ""
    try:
        Connection(server, user=dn, password=password, auto_bind=True, receive_timeout=10).unbind()
    except Exception:
        return None
    role = map_role(groups, "ldap_role_map", "ldap_default_role")
    return upsert_user("ldap", guid, username, name, mail, role)


def ldap_test():
    from ldap3 import Connection, Server
    svc = get_credential(int(db.get_setting("ldap_credential_id") or 0))
    if not svc:
        return False, "Pick the service account credential"
    try:
        with Connection(Server(db.get_setting("ldap_url"), connect_timeout=8), user=svc["username"],
                        password=svc["secret"], auto_bind=True) as c:
            c.search(db.get_setting("ldap_base_dn"), "(objectClass=user)", size_limit=5, attributes=["sAMAccountName"])
            return True, f"Bound as {svc['username']}; sample users: " + ", ".join(str(e.entry_dn) for e in c.entries[:5])
    except Exception as e:
        return False, f"{type(e).__name__}: {e}"


# ---------------------------------------------------------------- OpenID Connect (Entra ID / Google)
_pending: dict[str, dict] = {}
_plock = threading.Lock()
_disc: dict[str, tuple[float, dict]] = {}


def _discovery():
    issuer = db.get_setting("oidc_issuer").rstrip("/")
    hit = _disc.get(issuer)
    if hit and hit[0] > time.time() - 3600:
        return hit[1]
    d = httpx.get(issuer + "/.well-known/openid-configuration", timeout=10).json()
    _disc[issuer] = (time.time(), d)
    return d


def redirect_uri():
    return db.get_setting("oidc_public_url").rstrip("/") + "/api/sso/oidc/callback"


def oidc_start():
    if not config()["oidc"]:
        raise ValueError("Single sign-on is not enabled")
    d = _discovery()
    state, nonce, verifier = secrets.token_urlsafe(24), secrets.token_urlsafe(24), secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    with _plock:
        for k in [k for k, v in _pending.items() if v["t"] < time.time() - 600]:
            _pending.pop(k, None)
        _pending[state] = {"nonce": nonce, "verifier": verifier, "t": time.time()}
    q = httpx.QueryParams({"client_id": db.get_setting("oidc_client_id"), "response_type": "code",
                           "redirect_uri": redirect_uri(), "scope": "openid profile email", "state": state,
                           "nonce": nonce, "code_challenge": challenge, "code_challenge_method": "S256"})
    return f"{d['authorization_endpoint']}?{q}"


def oidc_callback(code, state):
    import jwt
    with _plock:
        p = _pending.pop(state or "", None)
    if not p or p["t"] < time.time() - 600:
        raise ValueError("Sign-in expired or was not started here. Try again.")
    d = _discovery()
    secret = get_credential(int(db.get_setting("oidc_credential_id") or 0))
    data = {"grant_type": "authorization_code", "code": code, "redirect_uri": redirect_uri(),
            "client_id": db.get_setting("oidc_client_id"), "code_verifier": p["verifier"]}
    if secret:
        data["client_secret"] = secret["secret"]
    tok = httpx.post(d["token_endpoint"], data=data, timeout=15)
    if tok.status_code != 200:
        raise ValueError(f"The identity provider refused the sign-in ({tok.status_code})")
    idt = tok.json()["id_token"]
    key = jwt.PyJWKClient(d["jwks_uri"]).get_signing_key_from_jwt(idt).key
    claims = jwt.decode(idt, key, algorithms=["RS256", "ES256"], audience=db.get_setting("oidc_client_id"),
                        issuer=d["issuer"], leeway=60)
    if claims.get("nonce") != p["nonce"]:
        raise ValueError("Sign-in check failed (nonce)")
    username = claims.get("preferred_username") or claims.get("email") or claims["sub"]
    groups = list(claims.get("groups") or []) + list(claims.get("roles") or [])
    if claims.get("hd"):
        groups.append(claims["hd"])   # Google Workspace domain, so a map line like "example.com=tech" works
    role = map_role(groups, "oidc_role_map", "oidc_default_role")
    return upsert_user("oidc", f"{d['issuer']}|{claims['sub']}", username.split("@")[0] if "@" in username else username,
                       claims.get("name") or username, claims.get("email") or (username if "@" in username else ""), role)
