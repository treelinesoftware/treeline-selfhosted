"""SQLite storage."""
import json
import os
import sqlite3
import threading

DATA_DIR = os.environ.get("COOKTRACKER_DATA", os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data"))
_local = threading.local()
write_lock = threading.RLock()

SCHEMA = """
CREATE TABLE IF NOT EXISTS books(
  id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, size INTEGER, title TEXT, author TEXT, ext TEXT, cover TEXT,
  status TEXT NOT NULL DEFAULT 'found', error TEXT, recipe_count INTEGER DEFAULT 0, imported_at TEXT);
CREATE TABLE IF NOT EXISTS recipes(
  id INTEGER PRIMARY KEY, book_id INTEGER REFERENCES books(id) ON DELETE SET NULL, source TEXT NOT NULL DEFAULT 'manual',
  source_name TEXT, url TEXT, title TEXT NOT NULL, description TEXT DEFAULT '', yield TEXT DEFAULT '', servings INTEGER,
  prep INTEGER, cook INTEGER, total INTEGER, category TEXT DEFAULT '', tags TEXT DEFAULT '[]', ingredients TEXT NOT NULL DEFAULT '[]',
  steps TEXT NOT NULL DEFAULT '[]', nutrition TEXT DEFAULT '', notes TEXT DEFAULT '', image TEXT, page INTEGER,
  favorite INTEGER DEFAULT 0, rating INTEGER DEFAULT 0, review INTEGER DEFAULT 0, edited INTEGER DEFAULT 0,
  fingerprint TEXT, hidden INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS recipes_fp ON recipes(fingerprint);
CREATE INDEX IF NOT EXISTS recipes_book ON recipes(book_id);
CREATE VIRTUAL TABLE IF NOT EXISTS recipe_search USING fts5(title, ingredients, tags, source, tokenize='porter unicode61 remove_diacritics 2');
CREATE TABLE IF NOT EXISTS plan(
  id INTEGER PRIMARY KEY, date TEXT NOT NULL, meal TEXT NOT NULL, recipe_id INTEGER REFERENCES recipes(id) ON DELETE CASCADE,
  note TEXT DEFAULT '', servings INTEGER, position INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS plan_date ON plan(date);
CREATE TABLE IF NOT EXISTS lists(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, start TEXT, end TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, sent_at TEXT);
CREATE TABLE IF NOT EXISTS list_items(
  id INTEGER PRIMARY KEY, list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE, key TEXT, name TEXT NOT NULL,
  amount TEXT DEFAULT '', count INTEGER DEFAULT 1, aisle TEXT DEFAULT 'Other', checked INTEGER DEFAULT 0, have INTEGER DEFAULT 0,
  manual INTEGER DEFAULT 0, used_in TEXT DEFAULT '[]', sent_at TEXT);
CREATE TABLE IF NOT EXISTS pantry(
  id INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, name TEXT NOT NULL, amount TEXT DEFAULT '', aisle TEXT DEFAULT 'Other', use_by TEXT,
  added_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
"""

DEFAULTS = {
    "servings": 4,
    "meals": ["Breakfast", "Lunch", "Dinner"],
    "staples": ["water", "ice", "ice water", "salt", "black pepper", "salt and pepper", "cooking spray", "nonstick cooking spray"],
    "share_code": os.environ.get("SHOPTRACKER_CODE", ""),
    "store": "",
    "week_start": 0,
}


def conn():
    c = getattr(_local, "c", None)
    if c is None:
        os.makedirs(DATA_DIR, exist_ok=True)
        c = sqlite3.connect(os.path.join(DATA_DIR, "cooktracker.sqlite"), timeout=30, isolation_level=None)
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA journal_mode=WAL")
        c.execute("PRAGMA foreign_keys=ON")
        _local.c = c
    return c


def init():
    conn().executescript(SCHEMA)
    with tx() as c:
        c.execute("UPDATE books SET status='found' WHERE status IN ('queued','importing')")


class tx:
    """with tx() as c: ...  -- one writer at a time, all or nothing."""

    def __enter__(self):
        write_lock.acquire()
        self.c = conn()
        self.outer = self.c.in_transaction
        if not self.outer:
            self.c.execute("BEGIN IMMEDIATE")
        return self.c

    def __exit__(self, et, ev, tb):
        try:
            if not self.outer:
                self.c.execute("ROLLBACK" if et else "COMMIT")
        finally:
            write_lock.release()


def rows(sql, *a):
    return [dict(r) for r in conn().execute(sql, a)]


def one(sql, *a):
    r = conn().execute(sql, a).fetchone()
    return dict(r) if r else None


def setting(key):
    r = one("SELECT value FROM settings WHERE key=?", key)
    return json.loads(r["value"]) if r else DEFAULTS.get(key)


def settings():
    return {k: setting(k) for k in DEFAULTS}


def set_setting(key, value):
    with tx() as c:
        c.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, json.dumps(value)))
