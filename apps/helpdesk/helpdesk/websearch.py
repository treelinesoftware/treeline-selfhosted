"""Internet lookup for known fixes: SearXNG (if configured) or DuckDuckGo HTML, plus page text extraction."""
import html
import re
from urllib.parse import parse_qs, unquote, urlparse

import httpx

from . import db

UA = "Mozilla/5.0 (X11; Linux x86_64) HelpdeskAssistant/1.0"
IP_RE = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}\b", re.I)


def redact(query):
    """Remove things that identify our network before a query leaves the building."""
    q = IP_RE.sub("", query)
    for h in db.q("SELECT name, address FROM hosts"):
        for v in (h["name"], h["address"]):
            if v and len(v) > 2:
                q = re.sub(re.escape(v), "", q, flags=re.I)
    for u in db.q("SELECT username FROM users"):
        q = re.sub(r"\b" + re.escape(u["username"]) + r"\b", "", q, flags=re.I)
    q = re.sub(r"\b[\w.-]+\.(local|lan|corp|internal|intra)\b", "", q, flags=re.I)
    return re.sub(r"\s+", " ", q).strip()


def search(query, limit=5):
    if db.get_setting("internet_search_enabled") != "1":
        return {"query": query, "results": [], "note": "Internet search is disabled by the admin."}
    if db.get_setting("redact_before_search") == "1":
        query = redact(query)
    searx = db.get_setting("searxng_url").strip()
    try:
        results = _searx(searx, query, limit) if searx else _ddg(query, limit)
    except Exception as e:
        return {"query": query, "results": [], "note": f"search failed: {e}"}
    return {"query": query, "results": results}


def _searx(base, query, limit):
    r = httpx.get(base.rstrip("/") + "/search", params={"q": query, "format": "json"},
                  headers={"User-Agent": UA}, timeout=20)
    r.raise_for_status()
    return [{"title": x.get("title", ""), "url": x.get("url", ""), "snippet": x.get("content", "")}
            for x in r.json().get("results", [])[:limit]]


def _ddg(query, limit):
    r = httpx.post("https://html.duckduckgo.com/html/", data={"q": query},
                   headers={"User-Agent": UA}, timeout=20, follow_redirects=True)
    r.raise_for_status()
    out = []
    blocks = re.findall(r'<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>(.*?)</a>.*?'
                        r'class="result__snippet"[^>]*>(.*?)</a>', r.text, re.S)
    for href, title, snip in blocks:
        if "uddg=" in href:
            href = unquote(parse_qs(urlparse(href).query).get("uddg", [href])[0])
        if "duckduckgo.com/y.js" in href:
            continue  # ads
        out.append({"title": _text(title), "url": href, "snippet": _text(snip)})
        if len(out) >= limit:
            break
    return out


def _text(fragment):
    s = re.sub(r"<(script|style|nav|header|footer)[^>]*>.*?</\1>", " ", fragment, flags=re.S | re.I)
    s = re.sub(r"<[^>]+>", " ", s)
    return re.sub(r"\s+", " ", html.unescape(s)).strip()


def fetch_page(url, max_chars=4000):
    if not re.match(r"^https?://", url):
        return ""
    try:
        r = httpx.get(url, headers={"User-Agent": UA}, timeout=15, follow_redirects=True)
        if "html" not in r.headers.get("content-type", "") and "text" not in r.headers.get("content-type", ""):
            return ""
        body = re.search(r"<(main|article)[^>]*>(.*?)</\1>", r.text, re.S | re.I)
        return _text(body.group(2) if body else r.text)[:max_chars]
    except Exception:
        return ""


def research(query, pages=2):
    """Search and pull text from the top pages, for the AI to read."""
    res = search(query)
    for item in res["results"][:pages]:
        item["page_text"] = fetch_page(item["url"])
    return res
