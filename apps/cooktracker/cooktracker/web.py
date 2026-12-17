"""Recipes from web pages: schema.org data sent by the bookmark button, a link, or pasted text."""
import html
import ipaddress
import json
import re
import socket
import urllib.error
import urllib.parse
import urllib.request

from . import extract
from . import ingredients as ing

AGENT = "CookTracker/1.0 (personal recipe manager)"
# These sites turn away automated visitors or forbid them in their terms, so only the in-browser button is used.
BUTTON_ONLY = ("allrecipes.com", "seriouseats.com", "simplyrecipes.com", "thespruceeats.com", "eatingwell.com", "foodandwine.com", "bhg.com")
USE_BUTTON = "{} doesn't allow apps to fetch its pages. Open the recipe in your browser and click your “Save to CookTracker” bookmark instead."


def plain(v):
    if isinstance(v, list):
        v = " ".join(plain(x) for x in v)
    if isinstance(v, dict):
        v = v.get("text") or v.get("name") or v.get("@value") or ""
    t = html.unescape(html.unescape(str(v or "")))
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", t)).strip()


def duration(v):
    m = re.match(r"^P(?:(\d+)D)?(?:T(?:([\d.]+)H)?(?:([\d.]+)M)?(?:[\d.]+S)?)?$", str(v or "").strip(), re.I)
    if m:
        return int(int(m[1] or 0) * 1440 + float(m[2] or 0) * 60 + float(m[3] or 0)) or None
    return extract.minutes(str(v or ""))


def find_recipe(node, depth=0):
    if depth > 8:
        return None
    if isinstance(node, list):
        return next((r for r in (find_recipe(x, depth + 1) for x in node) if r), None)
    if isinstance(node, dict):
        t = node.get("@type")
        if "Recipe" in (t if isinstance(t, list) else [t]) and (node.get("recipeIngredient") or node.get("ingredients")):
            return node
        return next((r for r in (find_recipe(node[k], depth + 1) for k in ("@graph", "mainEntity", "mainEntityOfPage", "itemListElement", "item") if k in node) if r), None)
    return None


def steps_of(v):
    out = []
    if isinstance(v, str):
        parts = re.split(r"(?:<br\s*/?>|</p>|</li>|\n)+", v)
        return [p for p in (plain(x) for x in parts) if p]
    for x in v if isinstance(v, list) else [v]:
        if isinstance(x, dict) and x.get("itemListElement"):
            out += steps_of(x["itemListElement"])
        elif x:
            t = plain(x)
            if t:
                out.append(t)
    return out


def from_jsonld(node, url=""):
    r = find_recipe(node)
    if not r:
        raise ValueError("That page doesn't contain a recipe CookTracker can read.")
    img = r.get("image")
    while isinstance(img, (list, dict)):
        img = (img[0] if img else "") if isinstance(img, list) else img.get("url", "")
    y = r.get("recipeYield")
    y = plain(max(y, key=lambda x: len(str(x))) if isinstance(y, list) and y else y)
    m = re.search(r"\d+", y)
    n = r.get("nutrition") if isinstance(r.get("nutrition"), dict) else {}
    facts = [f"{lab} {plain(n[k])}" for k, lab in (("calories", "Calories"), ("proteinContent", "Protein"), ("carbohydrateContent", "Carbs"),
                                                     ("fatContent", "Fat"), ("sodiumContent", "Sodium")) if n.get(k)]
    if not re.match(r"https?://", url or ""):
        url = r.get("url") if isinstance(r.get("url"), str) else ""
    host = re.sub(r"^www\.", "", urllib.parse.urlsplit(url).hostname or "")
    return dict(title=plain(r.get("name")), description=plain(r.get("description")), ingredients=[plain(x) for x in r.get("recipeIngredient") or r.get("ingredients")],
                steps=steps_of(r.get("recipeInstructions") or []), **{"yield": y if not y.isdigit() else f"{y} servings"}, servings=int(m[0]) if m else None,
                prep=duration(r.get("prepTime")), cook=duration(r.get("cookTime")), total=duration(r.get("totalTime")),
                image=img if isinstance(img, str) and img.startswith("https://") else "", url=url, nutrition=" · ".join(facts),
                source_name={"allrecipes.com": "Allrecipes"}.get(host, host))


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a):
        return None


def _public(url):
    u = urllib.parse.urlsplit(url)
    if u.scheme not in ("http", "https") or not u.hostname or u.port not in (None, 80, 443) or u.username:
        raise ValueError("Paste a full web address, starting with https://")
    try:
        ips = {a[4][0] for a in socket.getaddrinfo(u.hostname, u.port or 443, type=socket.SOCK_STREAM)}
    except OSError:
        raise ValueError(f"Couldn't find the site {u.hostname}.") from None
    if not all(ipaddress.ip_address(i.split("%")[0]).is_global for i in ips):
        raise ValueError("Only public websites can be imported.")
    return re.sub(r"^www\.", "", u.hostname)


def from_url(url):
    url = str(url or "").strip()
    opener = urllib.request.build_opener(_NoRedirect)
    for _ in range(5):
        host = _public(url)
        if host.endswith(BUTTON_ONLY):
            raise ValueError(USE_BUTTON.format(host))
        try:
            with opener.open(urllib.request.Request(url, headers={"User-Agent": AGENT, "Accept": "text/html"}), timeout=15) as r:
                page = r.read(5_000_000).decode(r.headers.get_content_charset() or "utf-8", "replace")
                break
        except urllib.error.HTTPError as e:
            if e.code in (301, 302, 303, 307, 308) and e.headers.get("Location"):
                url = urllib.parse.urljoin(url, e.headers["Location"])
                continue
            if e.code in (401, 403, 429, 503):
                raise ValueError(USE_BUTTON.format(host)) from None
            raise ValueError(f"{host} answered with error {e.code}.") from None
        except OSError:
            raise ValueError(f"{host} didn't answer.") from None
    else:
        raise ValueError("That link redirects too many times.")
    return from_html(page, url)


def from_html(page, url=""):
    for m in re.finditer(r"<script[^>]*application/ld\+json[^>]*>(.*?)</script>", page, re.S | re.I):
        try:
            node = json.loads(m[1].strip(), strict=False)
        except ValueError:
            continue
        if find_recipe(node):
            return from_jsonld(node, url)
    raise ValueError("That page doesn't contain a recipe CookTracker can read. You can copy the recipe's text and paste it instead.")


HEAD_ING = re.compile(r"^ingredients?\b.{0,20}$", re.I)
HEAD_DIR = re.compile(r"^(?:directions?|instructions?|method|preparation|steps)\b.{0,15}$", re.I)
NOISE = re.compile(r"^(?:jump to recipe|print|save|rate|share|advertisement|\d+ (?:photos?|ratings?|reviews?)|\d\.\d|add photo.*|keep screen awake|"
                   r"original recipe.*|cook mode.*|deselect all|ad|log in|subscribe|1/2x|1x|2x|oops!.*|local offers|shop ingredients.*|step \d+)$", re.I)
END = re.compile(r"^(?:nutrition facts|reviews|you(?:'|’)ll also love|more .*recipes|photos? of|related|home cooks made.*|i made it|comments)\b", re.I)


def from_text(text):
    """Pasted text: uses 'Ingredients' / 'Directions' headings when they're there, otherwise works it out."""
    text = str(text or "")[:200_000]
    if text.lstrip().startswith(("{", "[")):
        try:
            return from_jsonld(json.loads(text))
        except ValueError:
            pass
    if "ld+json" in text:
        return from_html(text)
    lines = [ing.clean(x) for x in text.splitlines()]
    lines = [x for x in lines if x and not NOISE.match(x)]
    if not lines:
        raise ValueError("Paste the recipe's text first.")
    title = next((x for x in lines if 3 < len(x) < 100 and not ing.looks_strong(x) and not HEAD_ING.match(x)), "Untitled recipe")
    i = next((n for n, x in enumerate(lines) if HEAD_ING.match(x)), None)
    d = next((n for n, x in enumerate(lines) if HEAD_DIR.match(x) and (i is None or n > i)), None)
    if i is None:
        i = next((n for n, x in enumerate(lines) if ing.looks_strong(x)), None)
        i = i - 1 if i is not None else None
    if i is None:
        raise ValueError("No ingredients were found in that text. Check that the whole recipe was copied.")
    if d is None:
        last = max((n for n, x in enumerate(lines) if ing.looks_strong(x)), default=i)
        while last + 1 < len(lines) and ing.looks_weak(lines[last + 1]):
            last += 1
        ings, steps = lines[i + 1:last + 1], lines[last + 1:]
    else:
        ings, steps = lines[i + 1:d], lines[d + 1:]
    cut = next((n for n, x in enumerate(steps) if END.match(x)), None)
    steps = extract.tidy_steps(steps[:cut])
    rows = []
    for x in ings:
        x = ing.strip_bullet(x)
        rows.append(["h" if x.endswith(":") and len(x) < 60 and not ing.looks_strong(x) else "i", x.rstrip(":")])
    return dict(title=title, ingredients=rows, steps=steps, description="", url="", source_name="",
                **{k: v for k, v in extract.meta_from(lines[:i + 1] + lines[d or 0:][:40] if d else lines).items()})
