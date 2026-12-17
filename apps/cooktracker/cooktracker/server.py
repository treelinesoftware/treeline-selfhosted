"""HTTP server: the JSON API and the web app. Standard library only."""
import argparse
import gzip
import ipaddress
import json
import logging
import mimetypes
import os
import re
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import db, library, pantry, planner, recipes, shoptracker, web

STATIC = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "static")
HOSTS = {h.strip().lower() for h in os.environ.get("COOKTRACKER_HOSTS", "").split(",") if h.strip()}
log = logging.getLogger("cooktracker")
ROUTES = []


def route(method, pattern):
    def deco(fn):
        ROUTES.append((method, re.compile("^" + pattern + "$"), fn))
        return fn
    return deco


class Bad(Exception):
    def __init__(self, status, msg):
        super().__init__(msg)
        self.status = status


# ---------- recipes ----------
@route("GET", "/api/recipes")
def _(q, b):
    flag = lambda k: q.get(k) == "1"
    return recipes.search(q=q.get("q", ""), category=q.get("category", ""), book=q.get("book"), source=q.get("source", ""), tag=q.get("tag", ""),
                          favorite=flag("favorite"), review=flag("review"), maxtime=q.get("maxtime"), sort=q.get("sort", ""), page=q.get("page", 1))


@route("GET", "/api/facets")
def _(q, b):
    return {"categories": db.rows("SELECT category name, count(*) n FROM recipes WHERE hidden=0 GROUP BY 1 ORDER BY 2 DESC"),
            "tags": db.rows("SELECT j.value name, count(*) n FROM recipes r, json_each(r.tags) j WHERE r.hidden=0 GROUP BY 1 ORDER BY 2 DESC LIMIT 40"),
            "books": db.rows("SELECT id, title name, recipe_count n FROM books WHERE recipe_count>0 ORDER BY title COLLATE NOCASE"),
            "total": db.one("SELECT count(*) n FROM recipes WHERE hidden=0")["n"],
            "favorites": db.one("SELECT count(*) n FROM recipes WHERE hidden=0 AND favorite=1")["n"],
            "review": db.one("SELECT count(*) n FROM recipes WHERE hidden=0 AND review=1")["n"], "all_categories": recipes.CATEGORIES}


@route("GET", r"/api/recipes/(\d+)")
def _(q, b, rid):
    return recipes.get(int(rid))


@route("POST", "/api/recipes")
def _(q, b):
    url = str(b.get("url") or "")
    data = recipes.normalise(b)
    with db.tx() as c:
        if url:
            old = c.execute("SELECT id FROM recipes WHERE url=? AND hidden=0", (data["url"],)).fetchone()
            if old and not b.get("again"):
                return {"id": old[0], "existed": True}
        return {"id": recipes.insert(c, data, source="web" if data["url"] else "manual")}


@route("PUT", r"/api/recipes/(\d+)")
def _(q, b, rid):
    allowed = {"title", "description", "yield", "servings", "prep", "cook", "total", "category", "tags", "ingredients", "steps", "nutrition", "notes",
               "favorite", "rating", "review", "image"}
    d = {k: v for k, v in b.items() if k in allowed}
    if not d:
        raise ValueError("Nothing to change.")
    return recipes.update(int(rid), d)


@route("DELETE", r"/api/recipes/(\d+)")
def _(q, b, rid):
    recipes.delete(int(rid))


@route("POST", "/api/preview")
def _(q, b):
    """Turn a link, pasted text or clipped page data into a draft; nothing is saved yet."""
    if b.get("url") and not b.get("data"):
        r = web.from_url(b["url"])
    elif b.get("data"):
        r = web.from_jsonld(b["data"], b.get("url", ""))
    else:
        r = web.from_text(b.get("text"))
    d = recipes.normalise(r)
    for k in ("ingredients", "steps", "tags"):
        d[k] = json.loads(d[k])
    return d


# ---------- books ----------
@route("GET", "/api/books")
def _(q, b):
    return {"books": db.rows("SELECT id,title,author,ext,status,error,recipe_count,path FROM books WHERE status!='ignored' ORDER BY status='done' DESC, title COLLATE NOCASE"),
            "state": library.state, "folder": library.EBOOKS}


@route("POST", "/api/books/scan")
def _(q, b):
    new = library.scan()
    for x in db.rows("SELECT id FROM books WHERE status='found'"):
        library.enqueue(x["id"])
    return {"new": new}


@route("GET", "/api/files")
def _(q, b):
    words = q.get("q", "").lower().split()
    if not words:
        return []
    have = {x["path"] for x in db.rows("SELECT path FROM books")}
    hits = [p for p in library.files if all(w in os.path.relpath(p, library.EBOOKS).lower() for w in words)]
    return [{"path": p, "name": os.path.basename(p), "folder": os.path.relpath(os.path.dirname(p), library.EBOOKS), "added": p in have} for p in hits[:40]]


@route("POST", "/api/books")
def _(q, b):
    bid = library.add(str(b.get("path", "")))
    if not bid:
        raise ValueError("That book is already in CookTracker.")
    library.enqueue(bid)
    return {"id": bid}


@route("POST", r"/api/books/(\d+)/import")
def _(q, b, bid):
    if not db.one("SELECT 1 FROM books WHERE id=?", int(bid)):
        raise KeyError
    return {"queued": library.enqueue(int(bid))}


# ---------- menu plan ----------
@route("GET", "/api/plan")
def _(q, b):
    planner.span(q.get("start"), q.get("end"))
    return planner.entries(q["start"], q["end"])


@route("POST", "/api/plan")
def _(q, b):
    return {"id": planner.add(b.get("date"), b.get("meal"), b.get("recipe_id"), b.get("note"), b.get("servings"))}


@route("PUT", r"/api/plan/(\d+)")
def _(q, b, pid):
    planner.change(int(pid), b)


@route("DELETE", r"/api/plan/(\d+)")
def _(q, b, pid):
    with db.tx() as c:
        c.execute("DELETE FROM plan WHERE id=?", (int(pid),))


@route("POST", "/api/plan/copy")
def _(q, b):
    return {"added": planner.copy(b.get("start"), b.get("end"), b.get("to"), b.get("times") or 1)}


@route("POST", "/api/plan/fill")
def _(q, b):
    return planner.fill(b.get("start"), b.get("end"), b.get("meals") or [], source=b.get("source", "all"), tags=[b["tag"]] if b.get("tag") else None,
                        maxtime=b.get("maxtime"), book=b.get("book"))


@route("POST", "/api/plan/clear")
def _(q, b):
    return {"removed": planner.clear(b.get("start"), b.get("end"), b.get("meals"))}


# ---------- shopping ----------
@route("GET", "/api/lists")
def _(q, b):
    return db.rows("""SELECT l.*, count(i.id) items, coalesce(sum(i.checked=0 AND i.have=0),0) todo FROM lists l
                      LEFT JOIN list_items i ON i.list_id=l.id GROUP BY l.id ORDER BY l.id DESC""")


@route("POST", "/api/lists")
def _(q, b):
    return {"id": planner.build_list(str(b.get("name") or ""), b.get("start"), b.get("end"), b.get("recipes"), b.get("meals"), b.get("list_id"))}


@route("GET", r"/api/lists/(\d+)")
def _(q, b, lid):
    return planner.get_list(int(lid))


@route("PUT", r"/api/lists/(\d+)")
def _(q, b, lid):
    name = str(b.get("name") or "").strip()[:100]
    if not name:
        raise ValueError("The list needs a name.")
    with db.tx() as c:
        c.execute("UPDATE lists SET name=? WHERE id=?", (name, int(lid)))


@route("DELETE", r"/api/lists/(\d+)")
def _(q, b, lid):
    with db.tx() as c:
        c.execute("DELETE FROM lists WHERE id=?", (int(lid),))


@route("POST", r"/api/lists/(\d+)/items")
def _(q, b, lid):
    return {"id": planner.add_item(int(lid), b.get("text", ""))}


@route("PUT", r"/api/items/(\d+)")
def _(q, b, iid):
    planner.change_item(int(iid), b)


@route("DELETE", r"/api/items/(\d+)")
def _(q, b, iid):
    with db.tx() as c:
        c.execute("DELETE FROM list_items WHERE id=?", (int(iid),))


@route("POST", r"/api/lists/(\d+)/send")
def _(q, b, lid):
    planner.get_list(int(lid))
    n = shoptracker.send(int(lid), db.setting("share_code"), b.get("store"))
    db.set_setting("store", str(b.get("store")).strip()[:60])
    return {"sent": n}


@route("GET", "/api/shoptracker")
def _(q, b):
    return shoptracker.status(db.setting("share_code"))


# ---------- pantry ----------
@route("GET", "/api/pantry")
def _(q, b):
    return {"items": pantry.items(), "common": pantry.common()}


@route("POST", "/api/pantry")
def _(q, b):
    return pantry.add(b.get("text"))


@route("PUT", r"/api/pantry/(\d+)")
def _(q, b, pid):
    pantry.change(int(pid), b)


@route("DELETE", r"/api/pantry/(\d+)")
def _(q, b, pid):
    with db.tx() as c:
        c.execute("DELETE FROM pantry WHERE id=?", (int(pid),))


@route("GET", "/api/pantry/meals")
def _(q, b):
    return pantry.ideas(category=q.get("category", ""), missing=q.get("missing"), maxtime=q.get("maxtime"), favorite=q.get("favorite") == "1",
                        use=[x for x in q.get("use", "").split(",") if x], page=q.get("page", 1))


@route("POST", r"/api/lists/(\d+)/stock")
def _(q, b, lid):
    return pantry.stock(int(lid))


# ---------- settings ----------
@route("GET", "/api/settings")
def _(q, b):
    return db.settings()


@route("PUT", "/api/settings")
def _(q, b):
    if "servings" in b:
        db.set_setting("servings", max(1, min(50, int(b["servings"]))))
    if "week_start" in b:
        db.set_setting("week_start", 1 if int(b["week_start"]) == 1 else 0)
    if "meals" in b:
        meals = [m for m in planner.MEALS if m in b["meals"]]
        if not meals:
            raise ValueError("Keep at least one meal.")
        db.set_setting("meals", meals)
    if "staples" in b:
        db.set_setting("staples", sorted({str(s).strip().lower()[:60] for s in b["staples"] if str(s).strip()}))
    if "share_code" in b:
        code = str(b["share_code"]).strip()
        if code:
            shoptracker.check_code(code)
        db.set_setting("share_code", code)
    return db.settings()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "CookTracker"
    sys_version = ""
    timeout = 60

    def log_message(self, fmt, *args):
        pass

    def reply(self, status, body=b"", kind="application/json; charset=utf-8", headers=()):
        zipped = len(body) > 1400 and kind.split(";")[0] in ("application/json", "text/html", "text/css", "text/javascript", "image/svg+xml") \
            and "gzip" in self.headers.get("Accept-Encoding", "")
        if zipped:
            body = gzip.compress(body, 5)
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        if zipped:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'")
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def host_ok(self):
        """Only answer to the server's own names, so a hostile web page can't reach the app by renaming itself to this address."""
        h = (urllib.parse.urlsplit("//" + self.headers.get("Host", "")).hostname or "").lower()
        if h in HOSTS or h == "localhost" or "." not in h and h:
            return True
        try:
            ipaddress.ip_address(h)
            return True
        except ValueError:
            return h.endswith((".local", ".lan", ".home", ".ts.net"))

    def handle_any(self):
        status = 200
        try:
            body = {}
            length = int(self.headers.get("Content-Length") or 0)
            if length > 6_000_000:
                self.close_connection = True
                raise Bad(413, "That's too much data for one recipe.")
            raw = self.rfile.read(length) if length else b""
            if not self.host_ok():
                raise Bad(403, "Unknown host name.")
            url = urllib.parse.urlsplit(self.path)
            path = urllib.parse.unquote(url.path)
            if self.command in ("GET", "HEAD") and not path.startswith("/api/"):
                return self.static(path)
            if self.command not in ("GET", "HEAD"):
                origin = self.headers.get("Origin")
                if origin and urllib.parse.urlsplit(origin).netloc != self.headers.get("Host"):
                    raise Bad(403, "Requests from other websites aren't accepted.")
                if raw or self.command in ("POST", "PUT"):
                    if not self.headers.get("Content-Type", "").startswith("application/json"):
                        raise Bad(415, "Expected JSON.")
                    try:
                        body = json.loads(raw or b"{}")
                    except ValueError:
                        raise Bad(400, "That request wasn't valid.") from None
                    if not isinstance(body, dict):
                        raise Bad(400, "That request wasn't valid.")
            q = {k: v[0] for k, v in urllib.parse.parse_qs(url.query).items()}
            method = "GET" if self.command == "HEAD" else self.command
            for m, rx, fn in ROUTES:
                hit = rx.match(path) if m == method else None
                if hit:
                    out = fn(q, body, *hit.groups())
                    return self.reply(200, json.dumps(out if out is not None else {"ok": True}, ensure_ascii=False).encode(), headers=[("Cache-Control", "no-store")])
            raise Bad(404, "Not found.")
        except Bad as e:
            status, msg = e.status, str(e)
        except shoptracker.ShopTrackerError as e:
            status, msg = 502, str(e)
        except KeyError:
            status, msg = 404, "That no longer exists."
        except (ValueError, TypeError) as e:
            status, msg = 400, str(e) if isinstance(e, ValueError) and not str(e).startswith(("invalid literal", "could not convert")) else "Something in that request wasn't filled in correctly."
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True
            return
        except Exception:
            log.exception("%s %s", self.command, self.path)
            status, msg = 500, "Something went wrong on the server. The details are in its log."
        self.reply(status, json.dumps({"error": msg}).encode())

    do_GET = do_HEAD = do_POST = do_PUT = do_DELETE = handle_any

    def static(self, path):
        m = re.fullmatch(r"/(img|page|cover)/(\d+)", path)
        if m:
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            try:
                n = int(m[2])
                data, kind = {"img": lambda: library.recipe_image(n, 1200 if q.get("big") else 420), "page": lambda: library.recipe_page(n),
                              "cover": lambda: library.book_cover(n)}[m[1]]()
            except Exception as e:
                if not isinstance(e, (KeyError, OSError)):
                    log.warning("picture %s: %s", path, e)
                return self.reply(404, b"", "text/plain")
            return self.reply(200, data, kind, [("Cache-Control", "max-age=604800")])
        name = "index.html" if path in ("/", "") else path.lstrip("/")
        full = os.path.realpath(os.path.join(STATIC, name))
        if not full.startswith(os.path.realpath(STATIC) + os.sep) or not os.path.isfile(full):
            raise Bad(404, "Not found.")
        with open(full, "rb") as f:
            data = f.read()
        tag = f'"{os.path.getmtime(full):.0f}-{len(data)}"'
        if self.headers.get("If-None-Match") == tag:
            return self.reply(304, b"", "text/plain", [("ETag", tag)])
        kind = {".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml",
                ".webmanifest": "application/manifest+json"}.get(os.path.splitext(full)[1]) or mimetypes.guess_type(full)[0] or "application/octet-stream"
        self.reply(200, data, kind + ("; charset=utf-8" if kind.startswith("text/") else ""), [("Cache-Control", "no-cache"), ("ETag", tag)])


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 64


def main():
    p = argparse.ArgumentParser(description="CookTracker")
    p.add_argument("--host", default=os.environ.get("HOST", "0.0.0.0"))
    p.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8090")))
    p.add_argument("--no-import", action="store_true", help="don't import newly found cookbooks at start")
    a = p.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    db.init()
    library.start(auto=not a.no_import)
    threading.Thread(target=pantry.known, daemon=True).start()      # so the first "what can I make" is quick
    log.info("CookTracker on http://%s:%s  data=%s  ebooks=%s", a.host, a.port, db.DATA_DIR, library.EBOOKS)
    Server((a.host, a.port), Handler).serve_forever()
