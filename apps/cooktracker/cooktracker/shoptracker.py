"""Send shopping items to a ShopTracker shared list (the same Firebase list the phone app and web app use)."""
import datetime as dt
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
from collections import Counter

from . import db

# Public web key of the ShopTracker Firebase project, the same one ShopTracker-Web ships to every browser.
KEY = os.environ.get("SHOPTRACKER_KEY", "")
PROJECT = os.environ.get("SHOPTRACKER_PROJECT", "")
HEADERS = {"Content-Type": "application/json", "Referer": "https://treelinesoftware.ca/"}
BASE = f"https://firestore.googleapis.com/v1/projects/{PROJECT}/databases/(default)/documents"
ROOT = f"projects/{PROJECT}/databases/(default)/documents"
COLOR = 4282339765                                  # blue tag so the family can see what came from CookTracker
_lock = threading.Lock()
_send_lock = threading.Lock()


class ShopTrackerError(Exception):
    pass


def _request(method, url, headers, body=None):
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except ValueError:
            return e.code, {}
    except OSError as e:
        raise ShopTrackerError("ShopTracker can't be reached. Check the server's internet connection and try again.") from e


def _token(fresh=False):
    path = os.path.join(db.DATA_DIR, "shoptracker-login.json")
    with _lock:
        s = {}
        if not fresh and os.path.exists(path):
            try:
                with open(path) as f:
                    s = json.load(f)
            except ValueError:
                s = {}
            if s.get("expires", 0) > time.time():
                return s["id"], s.get("uid", "")
            if s.get("refresh"):
                st, d = _request("POST", f"https://securetoken.googleapis.com/v1/token?key={KEY}", HEADERS,
                                 {"grant_type": "refresh_token", "refresh_token": s["refresh"]})
                if st == 200:
                    return _save(path, d["id_token"], d["refresh_token"], d["expires_in"], d.get("user_id", s.get("uid", "")))
        st, d = _request("POST", f"https://identitytoolkit.googleapis.com/v1/accounts:signUp?key={KEY}", HEADERS, {"returnSecureToken": True})
        if st != 200:
            raise ShopTrackerError("ShopTracker wouldn't accept the sign-in: " + str(d.get("error", {}).get("message", st)))
        return _save(path, d["idToken"], d["refreshToken"], d["expiresIn"], d.get("localId", ""))


def _save(path, tok, refresh, secs, uid):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump({"id": tok, "refresh": refresh, "expires": time.time() + int(secs) - 300, "uid": uid}, f)
    return tok, uid


def _call(method, url, body=None):
    for fresh in (False, True):
        tok, uid = _token(fresh)
        st, d = _request(method, url, {**HEADERS, "Authorization": "Bearer " + tok}, body)
        if st not in (401, 403):
            break
    if st != 200:
        raise ShopTrackerError(f"ShopTracker refused the request ({d.get('error', {}).get('message', st)}).")
    return d


def check_code(code):
    if not re.fullmatch(r"[A-Za-z0-9]{4,12}", code or ""):
        raise ShopTrackerError("Add your ShopTracker share code in Settings first. It's in ShopTracker under Manage Lists → Share.")
    return code


def _val(v):
    for k, x in v.items():
        return int(x) if k == "integerValue" else x
    return None


def current(code):
    out, page = [], ""
    while True:
        d = _call("GET", f"{BASE}/shared_lists/{check_code(code)}/products?pageSize=300" + (f"&pageToken={page}" if page else ""))
        for doc in d.get("documents", []):
            f = {k: _val(v) for k, v in doc.get("fields", {}).items()}
            out.append({"name": str(f.get("name") or "").strip(), "store": str(f.get("storeName") or "").strip(),
                        "quantity": f.get("quantity") or 1, "purchased": bool(f.get("isPurchased"))})
        page = d.get("nextPageToken")
        if not page:
            return out


def status(code):
    items = current(code)
    stores = [s for s, _ in Counter(i["store"] for i in items if i["store"]).most_common()]
    return {"ok": True, "items": len([i for i in items if not i["purchased"]]), "stores": stores}


def label(item):
    """'Butter · 1/2 cup'; plain counts go in ShopTracker's own quantity box instead."""
    amt = (item["amount"] or "").strip()
    if amt and not re.fullmatch(r"\d+", amt):
        return f"{item['name']} · {amt}"
    return item["name"]


def send(lid, code, store, item_ids=None):
    """Adds the still-to-buy items in one all-or-nothing write. Each item is sent only once."""
    code, store = check_code(code), str(store or "").strip()[:60]
    if not store:
        raise ShopTrackerError("Choose which store these items are for.")
    with _send_lock:
        items = db.rows("SELECT * FROM list_items WHERE list_id=? AND checked=0 AND have=0 AND sent_at IS NULL ORDER BY aisle,name", lid)
        if item_ids is not None:
            items = [i for i in items if i["id"] in set(item_ids)]
        if not items:
            raise ShopTrackerError("Everything on this list has already been sent, ticked off or marked as in the kitchen.")
        _, uid = _token()
        base = int(time.time() * 1000) * 1000
        S, B, I, D = (lambda v: {"stringValue": v}), (lambda v: {"booleanValue": v}), (lambda v: {"integerValue": str(v)}), (lambda v: {"doubleValue": v})
        N = {"nullValue": None}
        writes = []
        for n, i in enumerate(items):
            pid = base + n
            plain = re.fullmatch(r"\d+", (i["amount"] or "").strip())
            fields = {"id": I(pid), "name": S(label(i)), "storeId": I(base + 999999), "storeName": S(store), "type": S(i["aisle"]), "location": S(""),
                      "isPurchased": B(False), "currentPrice": D(0), "beforePrice": D(0), "isOnSale": B(False), "isTaxable": B(False),
                      "quantity": I(i["count"] if plain else 1), "categoryId": N, "isPantryItem": B(False), "lastPurchasedDate": N, "barcode": N,
                      "addedByUid": S(uid), "addedByColor": I(COLOR)}
            writes.append({"update": {"name": f"{ROOT}/shared_lists/{code}/products/{pid}", "fields": fields}, "currentDocument": {"exists": False}})
        for k in range(0, len(writes), 400):
            _call("POST", f"{BASE}:commit", {"writes": writes[k:k + 400]})
            now = dt.datetime.now().isoformat(timespec="seconds")
            with db.tx() as c:
                c.executemany("UPDATE list_items SET sent_at=? WHERE id=?", [(now, i["id"]) for i in items[k:k + 400]])
                c.execute("UPDATE lists SET sent_at=? WHERE id=?", (now, lid))
        return len(items)
