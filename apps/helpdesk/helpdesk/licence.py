"""Editions, signed licences, free-edition limits and sponsor cards.

Free edition: sponsor cards shown to staff, up to 25 managed systems, 2 staff accounts and 100 AI-handled
tickets a month; premium features (AI auto-fix, AD/SSO sign-in) locked.
A licence from Treeline (signed with ECDSA P-256, verified offline with licence_public_key.pem) lifts
whatever it lists. Licences are issued by hand against an invoice.
"""
import base64
import datetime as dt
import json
import re
import secrets
import threading
import time
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

from . import db

PUBKEY_PATH = Path(__file__).with_name("licence_public_key.pem")
GRACE_DAYS = 14
FREE_LIMITS = {"hosts": 25, "staff": 2, "ai_tickets_month": 100}
FEATURES = {
    "no_ads": "No sponsor cards",
    "unlimited": "No limits on systems, staff or AI tickets",
    "auto_fix": "AI auto-fix: approved fix templates the AI may run on its own",
    "sso": "Sign in with Active Directory / LDAP, Microsoft Entra ID or Google",
    "webmonitor_pro": "WebMonitor Pro features",
}
LIMIT_LABELS = {"hosts": "managed systems", "staff": "staff accounts", "ai_tickets_month": "AI-handled tickets this month"}
UPGRADE_URL = "https://treelinesoftware.ca"


class LimitReached(Exception):
    pass


def _pad(s):
    return s + "=" * (-len(s) % 4)


def _unwrap(text, kind):
    m = re.search(r"-----BEGIN TREELINE (\w+)-----(.*?)-----END TREELINE \1-----", text or "", re.S)
    if not m or m.group(1) != kind:
        raise ValueError(f"Paste the whole block, from -----BEGIN TREELINE {kind}----- to the END line.")
    try:
        body_b64, sig_b64 = "".join(m.group(2).split()).split(".")
        body, sig = base64.urlsafe_b64decode(_pad(body_b64)), base64.urlsafe_b64decode(_pad(sig_b64))
    except Exception:
        raise ValueError("The block is damaged (could not decode it).")
    pub = serialization.load_pem_public_key(PUBKEY_PATH.read_bytes())
    try:
        pub.verify(sig, body, ec.ECDSA(hashes.SHA256()))
    except InvalidSignature:
        raise ValueError("Signature check failed: this was not issued by Treeline or it was changed.")
    return json.loads(body)


def install_id():
    v = db.get_setting("install_id")
    if not v:
        v = secrets.token_hex(16)
        db.set_setting("install_id", v)
    return v


def _evaluate(payload):
    """(status, message) for a verified payload: valid | grace | expired | wrong_install."""
    if payload.get("install_id") and payload["install_id"] != install_id():
        return "wrong_install", "This licence was issued for a different installation."
    exp = payload.get("expires")
    if exp:
        days = (dt.date.fromisoformat(exp) - dt.date.today()).days
        if days < -GRACE_DAYS:
            return "expired", f"Expired on {exp}. Renew to restore paid features."
        if days < 0:
            return "grace", f"Expired on {exp}; paid features stay on for {GRACE_DAYS + days} more days."
    return "valid", ""


_cache = {"at": 0, "val": None}
_lock = threading.Lock()


def current():
    """The effective edition: features, limits, licence details and status. Cached for 60 s."""
    with _lock:
        if _cache["val"] and time.time() - _cache["at"] < 60:
            return _cache["val"]
        out = {"edition": "free", "features": [], "limits": dict(FREE_LIMITS), "status": "none", "message": "",
               "customer": None, "expires": None, "lid": None, "install_id": install_id()}
        text = db.get_setting("licence")
        if text:
            try:
                p = _unwrap(text, "LICENCE")
                status, msg = _evaluate(p)
                out.update(status=status, message=msg, customer=p.get("customer"), expires=p.get("expires"),
                           lid=p.get("lid"), licensed_edition=p.get("edition"), email=p.get("email"))
                if status in ("valid", "grace"):
                    out["edition"] = p.get("edition", "pro")
                    out["features"] = sorted(set(p.get("features", [])))
                    lim = dict(FREE_LIMITS)
                    lim.update(p.get("limits") or {})
                    if "unlimited" in out["features"]:
                        lim = {k: None for k in lim}
                    out["limits"] = lim
            except Exception as e:
                out.update(status="invalid", message=str(e))
        _cache.update(at=time.time(), val=out)
        return out


def invalidate():
    with _lock:
        _cache["at"] = 0


def has(feature):
    return feature in current()["features"]


def install(text):
    p = _unwrap(text, "LICENCE")          # raises ValueError with a readable reason
    status, msg = _evaluate(p)
    if status in ("wrong_install", "expired"):
        raise ValueError(msg)
    db.set_setting("licence", text.strip())
    invalidate()
    return p


def remove():
    db.set_setting("licence", "")
    invalidate()


# ---------------------------------------------------------------- limits
def month_key():
    return time.strftime("%Y-%m")


def usage():
    from .security import perms_for
    staff = 0
    for u in db.q("SELECT role FROM users WHERE disabled=0"):
        p = perms_for(u["role"])
        if "ticket.view_team" in p or "ticket.view_all" in p:
            staff += 1
    ai = db.one("SELECT value FROM settings WHERE key=?", ("ai_usage_" + month_key(),))
    return {"hosts": db.one("SELECT COUNT(*) n FROM hosts")["n"], "staff": staff,
            "ai_tickets_month": int(ai["value"]) if ai else 0}


def check(limit, adding=1):
    """Raise LimitReached if adding `adding` more would pass the edition's limit."""
    cap = current()["limits"].get(limit)
    if cap is None:
        return
    used = usage()[limit]
    if used + adding > cap:
        raise LimitReached(f"The free edition allows {cap} {LIMIT_LABELS[limit]} ({used} in use). "
                           f"A Treeline subscription removes this limit.")


def role_is_staff(role):
    from .security import perms_for
    p = perms_for(role)
    return "ticket.view_team" in p or "ticket.view_all" in p


def take_ai_ticket(ticket_id):
    """Count a ticket against this month's AI allowance the first time the AI works it. False = over limit."""
    t = db.one("SELECT ai_counted FROM tickets WHERE id=?", (ticket_id,))
    if not t or t["ai_counted"]:
        return True
    cap = current()["limits"].get("ai_tickets_month")
    key = "ai_usage_" + month_key()
    used = int(db.get_setting(key) or 0)
    if cap is not None and used >= cap:
        return False
    db.set_setting(key, used + 1)
    db.ex("UPDATE tickets SET ai_counted=1 WHERE id=?", (ticket_id,))
    return True


# ---------------------------------------------------------------- sponsor cards
_feed = {"at": 0, "cards": None}
HOUSE_CARDS = [
    {"id": "house-pro", "title": "Treeline Pro: no ads, no limits",
     "text": "Unlimited systems, staff and AI tickets, plus AI auto-fix and Active Directory / SSO sign-in.",
     "url": UPGRADE_URL, "sponsor": "Treeline Software"},
    {"id": "house-autofix", "title": "Let the AI fix the routine stuff",
     "text": "AI auto-fix runs the fixes you approve in advance (restart a service, clear a print queue) on its own, with a full audit trail.",
     "url": UPGRADE_URL, "sponsor": "Treeline Software"},
]


def _image_data_uri(url):
    """Fetch a sponsor image server-side and inline it, so the browser never contacts the sponsor (and CSP stays strict)."""
    import httpx
    try:
        r = httpx.get(url, timeout=10, follow_redirects=True)
        ctype = r.headers.get("content-type", "").split(";")[0]
        if r.status_code == 200 and ctype in ("image/png", "image/jpeg", "image/webp", "image/gif") and len(r.content) <= 200_000:
            return f"data:{ctype};base64," + base64.b64encode(r.content).decode()
    except Exception:
        pass
    return None


def sponsor_cards():
    """Signed sponsor feed from Treeline (refreshed every 6 h), falling back to Treeline's own cards."""
    if time.time() - _feed["at"] < 6 * 3600 and _feed["cards"] is not None:
        return _feed["cards"]
    cards = []
    url = db.get_setting("sponsor_feed_url").strip()
    if url:
        try:
            import httpx
            payload = _unwrap(httpx.get(url, timeout=10, follow_redirects=True).text, "SPONSORS")
            today = dt.date.today().isoformat()
            for c in payload.get("cards", [])[:20]:
                if not str(c.get("url", "")).startswith("https://"):
                    continue
                if (c.get("starts") and c["starts"] > today) or (c.get("ends") and c["ends"] < today):
                    continue
                card = {k: str(c.get(k, ""))[:300] for k in ("id", "title", "text", "url", "sponsor")}
                card["weight"] = max(1, min(10, int(c.get("weight", 1) or 1)))
                if str(c.get("image", "")).startswith("https://"):
                    card["image"] = _image_data_uri(c["image"])
                cards.append(card)
        except Exception:
            cards = []
    _feed.update(at=time.time(), cards=cards or HOUSE_CARDS)
    return _feed["cards"]


def pick_card(seed=None):
    import random
    cards = sponsor_cards()
    if not cards:
        return None
    rnd = random.Random(seed)
    return rnd.choices(cards, weights=[c.get("weight", 1) for c in cards])[0]
