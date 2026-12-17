"""The ebook collection: find cookbooks on the NAS and import their recipes in the background."""
import io
import html
import json
import logging
import os
import queue
import re
import subprocess
import threading
import zipfile

from . import db, extract, recipes

EBOOKS = os.environ.get("COOKTRACKER_EBOOKS", "/var/lib/cooktracker/cookbooks")
LIKELY = re.compile(r"cookbook|cooking|recipe|baking|\bbake|bakers?\b(?!.*kline)|cupcake|\bcakes?\b|grilling|instant.?pot|slow.?cooker|crock.?pot|doughnut|treats|"
                    r"food ideas|panini|skillet|homemade bread|meals\b|kitchen|dutch oven|one-pot|pineer cooks|pioneer|pastry|dessert|"
                    r"chrissy teigen|belly.fat.cure|virgin.diet|feed.your.family|mediterranean.diet", re.I)
UNLIKELY = re.compile(r"packt|oreilly|apress|programming|electronics|nmap|arduino|python|linux|administrator|android|oracle|moodle|network|"
                      r"recipe for magic|baking life of|cancer|mystery|modern pioneering.*txt|science of baking|raspberry pi|developer|excel\b|\bios\b|sql|javascript|"
                      r"meth|explosive|anarchist|drug", re.I)
jobs = queue.Queue()
state = {"scanning": False, "current": None, "files": 0}
files = []                                         # every epub/pdf in the collection, for 'add another book'
log = logging.getLogger("cooktracker")


def is_cookbook(path):
    rel = os.path.relpath(path, EBOOKS)
    name = os.path.basename(path)
    if re.search(r"(?:^|/)\d*\.? ?cooking/", rel, re.I):
        return True
    words = re.sub(r"[_.]+", " ", name)
    return bool(LIKELY.search(words)) and not UNLIKELY.search(re.sub(r"[_.]+", " ", rel))


def pretty(name):
    t = re.sub(r"\.(epub|pdf)$", "", name, flags=re.I)
    t = re.sub(r"\((?:retail|epub|mobi|gnv64|[^)]*epub[^)]*)\)|\[[^\]]*\]", "", t, flags=re.I)
    t = re.sub(r"_-_", " - ", t).replace("-_", ", ").replace("_", " ")
    if t.count(" ") < 2:
        t = re.sub(r"(?<=[a-z])(?=[A-Z0-9])", " ", t)
    t = re.sub(r"^\d{4}-\d\d-\d\d ", "", t)
    return re.sub(r"\s+", " ", t).strip(" -")


def scan():
    """Walk the collection; returns how many new cookbooks turned up. Copies of the same file are ignored."""
    if state["scanning"]:
        return 0
    state["scanning"] = True
    try:
        if not os.path.isdir(EBOOKS) or not os.listdir(EBOOKS):
            raise OSError(f"The ebook folder {EBOOKS} isn't reachable.")
        found = []
        for root, dirs, names in os.walk(EBOOKS):
            dirs[:] = [d for d in dirs if not d.startswith((".", "@", "#"))]
            for n in names:
                if n.lower().endswith((".epub", ".pdf")) and not n.startswith("."):
                    found.append(os.path.join(root, n))
        files[:] = sorted(found, key=lambda p: os.path.basename(p).lower())
        state["files"] = len(files)
        new = 0
        have = {(b["size"], os.path.basename(b["path"]).lower()[:24]) for b in db.rows("SELECT path,size FROM books")}
        sizes = {s for s, _ in have}
        # prefer the copy in the Cooking folder
        for p in sorted((p for p in files if is_cookbook(p)), key=lambda p: ("/2. Cooking/" not in p, len(p))):
            size = os.path.getsize(p)
            if size in sizes:
                continue
            sizes.add(size)
            new += add(p, size) is not None
        return new
    finally:
        state["scanning"] = False


def add(path, size=None):
    path = os.path.realpath(path)
    if not path.startswith(os.path.realpath(EBOOKS) + os.sep) or not path.lower().endswith((".epub", ".pdf")) or not os.path.isfile(path):
        raise ValueError("That file isn't in the ebook collection.")
    with db.tx() as c:
        cur = c.execute("INSERT OR IGNORE INTO books(path,size,title,ext) VALUES(?,?,?,?)",
                        (path, size or os.path.getsize(path), pretty(os.path.basename(path)), path.rsplit(".", 1)[-1].lower()))
        return cur.lastrowid if cur.rowcount else None


def enqueue(book_id):
    with db.tx() as c:
        n = c.execute("UPDATE books SET status='queued', error=NULL WHERE id=? AND status NOT IN ('queued','importing')", (book_id,)).rowcount
    if n:
        jobs.put(book_id)
    return bool(n)


def clean_title(meta, path):
    m = html.unescape(html.unescape(meta or "")).strip()
    if len(m) < 4 or re.search(r"unknown|untitled|\.indd|microsoft word|^[a-z0-9]{8,}$|!", m, re.I) or re.search(r"_", m):
        return pretty(os.path.basename(path))
    return m[:160]


def import_book(bid):
    b = db.one("SELECT * FROM books WHERE id=?", bid)
    if not b:
        return
    state["current"] = b["title"]
    with db.tx() as c:
        c.execute("UPDATE books SET status='importing' WHERE id=?", (bid,))
    try:
        got = extract.book_recipes(b["path"])
        title = clean_title(got["title"], b["path"])
        author = (got["author"] or "").strip()
        if re.search(r"unknown|^$", author, re.I):
            author = ""
        ready = []
        for r in got["recipes"]:
            try:
                ready.append((recipes.normalise({**r, "source_name": title}), r))
            except ValueError:
                pass
        with db.tx() as c:
            # keep anything the family has touched; refresh the rest
            c.execute("""DELETE FROM recipe_search WHERE rowid IN (SELECT id FROM recipes WHERE book_id=? AND hidden=0 AND edited=0 AND favorite=0
                         AND rating=0 AND notes='' AND id NOT IN (SELECT recipe_id FROM plan WHERE recipe_id IS NOT NULL))""", (bid,))
            c.execute("""DELETE FROM recipes WHERE book_id=? AND hidden=0 AND edited=0 AND favorite=0 AND rating=0 AND notes=''
                         AND id NOT IN (SELECT recipe_id FROM plan WHERE recipe_id IS NOT NULL)""", (bid,))
            seen = {x[0] for x in c.execute("SELECT fingerprint FROM recipes")}
            touched = {x[0].lower() for x in c.execute("SELECT title FROM recipes WHERE book_id=? AND edited=1", (bid,))}
            for data, r in ready:
                fp = recipes.fingerprint(data["title"], json.loads(data["ingredients"]))
                if fp in seen or data["title"].lower() in touched:
                    continue
                seen.add(fp)
                recipes.insert(c, data, book_id=bid, source="book", page=r["page"], review=int(r["review"]))
            n = c.execute("SELECT count(*) FROM recipes WHERE book_id=? AND hidden=0", (bid,)).fetchone()[0]
            status, err = ("done", None) if n else \
                ("empty", "All of its recipes are already here from another copy.") if len(ready) > 4 else ("empty", "No recipes were recognised in this book.")
            name = os.path.basename(b["path"])
            if not ready and is_cookbook(b["path"]) and not re.search(r"/\d*\.? ?cooking/", b["path"], re.I) and not re.search(r"cookbook|recipe|dessert|cooking", name, re.I):
                status = "ignored"                 # a novel whose file name only looked like a cookbook
            c.execute("UPDATE books SET status=?,error=?,title=?,author=?,cover=?,recipe_count=?,imported_at=CURRENT_TIMESTAMP WHERE id=?",
                      (status, err, title, author, got["cover"], n, bid))
        log.info("imported %s: %s recipes", title, n)
    except Exception as e:                         # one bad file must not stop the queue
        log.warning("import failed: %s: %s", b["path"], e, exc_info=not isinstance(e, ValueError))
        msg = str(e) if isinstance(e, (ValueError, OSError)) else f"Couldn't read this file ({type(e).__name__})."
        with db.tx() as c:
            c.execute("UPDATE books SET status='failed', error=? WHERE id=?", (msg[:300], bid))
    finally:
        state["current"] = None


def worker():
    while True:
        import_book(jobs.get())


def start(auto=True):
    threading.Thread(target=worker, daemon=True, name="importer").start()

    def first():
        try:
            scan()
            if auto:
                for b in db.rows("SELECT id FROM books WHERE status='found' ORDER BY id"):
                    enqueue(b["id"])
        except Exception:
            log.exception("scan failed")
    threading.Thread(target=first, daemon=True, name="scanner").start()


# ---------- pictures ----------

def shrink(data, width=900):
    try:
        from PIL import Image
        im = Image.open(io.BytesIO(data))
        im.load()
        if im.mode not in ("RGB", "L"):
            im = im.convert("RGB")
        im.thumbnail((width, width * 2))
        out = io.BytesIO()
        im.save(out, "JPEG", quality=82, progressive=True)
        return out.getvalue(), "image/jpeg"
    except Exception:
        kind = "image/png" if data[:4] == b"\x89PNG" else "image/gif" if data[:3] == b"GIF" else "image/jpeg" if data[:2] == b"\xff\xd8" else None
        if not kind:
            raise KeyError
        return data, kind


def cached(name, make):
    folder = os.path.join(db.DATA_DIR, "images")
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, name)
    if not os.path.exists(path):
        data, _ = make()
        tmp = f"{path}.{threading.get_ident()}"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, path)
    with open(path, "rb") as f:
        data = f.read()
    return data, "image/png" if data[:4] == b"\x89PNG" else "image/gif" if data[:3] == b"GIF" else "image/jpeg"


def from_zip(path, member):
    with zipfile.ZipFile(path) as z:
        return z.read(member)


def pdf_page(path, page, dpi):
    p = subprocess.run(["pdftoppm", "-jpeg", "-r", str(dpi), "-f", str(page), "-l", str(page), path], capture_output=True, timeout=60, check=True)
    if not p.stdout:
        raise KeyError
    return p.stdout, "image/jpeg"


def recipe_image(rid, width):
    r = db.one("SELECT r.image, b.path, b.id bid, b.size FROM recipes r JOIN books b ON b.id=r.book_id WHERE r.id=?", rid)
    if not r or not r["image"]:
        raise KeyError
    tag = re.sub(r"[^\w.-]", "_", r["image"])[-80:]
    return cached(f"b{r['bid']}-{r['size']}-{tag}-{width}", lambda: shrink(from_zip(r["path"], r["image"]), width))


def recipe_page(rid):
    r = db.one("SELECT r.page, b.path, b.id bid, b.size FROM recipes r JOIN books b ON b.id=r.book_id WHERE r.id=?", rid)
    if not r or not r["page"]:
        raise KeyError
    return cached(f"p{r['bid']}-{r['size']}-{r['page']}", lambda: pdf_page(r["path"], r["page"], 110))


def book_cover(bid):
    b = db.one("SELECT * FROM books WHERE id=?", bid)
    if not b:
        raise KeyError
    if b["ext"] == "pdf":
        return cached(f"c{bid}-{b['size']}", lambda: shrink(pdf_page(b["path"], 1, 60)[0], 300))
    if not b["cover"]:
        raise KeyError
    return cached(f"c{bid}-{b['size']}", lambda: shrink(from_zip(b["path"], b["cover"]), 300))
