"""Find the recipes inside ebooks (EPUB) and PDFs.

Cookbooks all mark recipes up differently but each book is consistent with itself, so this learns the book's
own style: which paragraph styles / fonts hold ingredients and which hold recipe titles, then cuts the book up.
"""
import collections
import html.parser
import os
import posixpath
import re
import subprocess
import tempfile
import urllib.parse
import xml.etree.ElementTree as ET
import zipfile

from . import ingredients as ing

BLOCK_TAGS = {"p", "div", "li", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "blockquote", "dt", "dd", "section",
              "article", "table", "ul", "ol", "body", "hr", "aside", "figure", "figcaption", "header", "pre", "caption"}
HEADS = {"h1", "h2", "h3", "h4", "h5", "h6"}


class Block:
    __slots__ = ("text", "cls", "head", "bold", "size", "img", "page", "left", "top", "src", "strong", "ing", "toc")

    def __init__(self, text="", cls="", head=0, bold=False, size=0, img=None, page=0, left=0, top=0, src=""):
        self.text, self.cls, self.head, self.bold, self.size, self.img = text, cls, head, bold, size, img
        self.page, self.left, self.top, self.src = page, left, top, src
        self.strong = self.ing = self.toc = False


class HtmlBlocks(html.parser.HTMLParser):
    """Flatten a chapter to a list of paragraphs, remembering each one's tag and class."""

    def __init__(self, src):
        super().__init__(convert_charrefs=True)
        self.src, self.out, self.stack, self.buf = src, [], [], []
        self.skip = 0
        self.links = self.chars = self.boldc = 0
        self.inner = ""

    def flush(self):
        raw = "".join(self.buf)
        self.buf = []
        parts = [ing.clean(x) for x in raw.split("\n")] if "\n" in raw else [ing.clean(raw)]
        block = next(((t, c) for t, c in reversed(self.stack) if t in BLOCK_TAGS), ("", ""))
        if block[0] in ("tr", "li") and not block[1]:
            outer = next((c for t, c in reversed(self.stack) if c and t in BLOCK_TAGS), "")
            block = (block[0], outer)
        head = next((int(t[1]) for t, c in reversed(self.stack) if t in HEADS), 0)
        cls = f"{block[0]}.{block[1]}" + (f"/{self.inner}" if self.inner else "")
        bold = self.chars and self.boldc / self.chars > .8
        link = self.chars and self.links / self.chars > .8
        for t in parts:
            if t and not (link and len(t) < 90 and not head):
                self.out.append(Block(t, cls, head, bool(bold), src=self.src))
        self.links = self.chars = self.boldc = 0
        self.inner = ""

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in ("script", "style", "head"):
            self.skip += tag != "head"
        if tag in BLOCK_TAGS:
            self.flush()
        if tag in ("td", "th"):
            self.buf.append(" ")
        if tag == "br":
            self.buf.append("\n")
        elif tag in ("img", "image"):
            src = a.get("src") or a.get("xlink:href") or a.get("href")
            if src:
                self.flush()
                path = posixpath.normpath(posixpath.join(posixpath.dirname(self.src), urllib.parse.unquote(src)))
                self.out.append(Block(img=path, src=self.src))
        elif tag not in ("hr", "meta", "link", "col", "input"):
            if tag == "span" and not self.inner and not "".join(self.buf).strip():
                self.inner = a.get("class") or ""
            self.stack.append((tag, (a.get("class") or "")))

    def handle_startendtag(self, tag, attrs):
        if tag in ("img", "image", "br"):
            self.handle_starttag(tag, attrs)
        elif tag in BLOCK_TAGS:
            self.flush()

    def handle_endtag(self, tag):
        if tag in ("script", "style"):
            self.skip = max(0, self.skip - 1)
        if tag in BLOCK_TAGS:
            self.flush()
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                del self.stack[i:]
                break

    def handle_data(self, data):
        if self.skip or any(t == "head" for t, _ in self.stack):
            return
        self.buf.append(re.sub(r"\s+", " ", data))
        n = len(data.strip())
        self.chars += n
        tags = [t for t, _ in self.stack]
        if "a" in tags:
            self.links += n
        if "b" in tags or "strong" in tags or any("bold" in c.lower() for _, c in self.stack[-3:]):
            self.boldc += n


def _local(tag):
    return tag.rsplit("}", 1)[-1]


def norm_title(t):
    return re.sub(r"[^a-z0-9]+", " ", t.lower().replace("’", "").replace("'", "")).strip()


def read_epub(path):
    """-> (title, author, cover, blocks, toc titles, {image: bytes})"""
    z = zipfile.ZipFile(path)
    names = set(z.namelist())
    opf = next((n for n in names if n.lower().endswith(".opf")), None)
    title = author = ""
    cover, order, toc, labels = None, [], set(), {}
    sizes = {i.filename: i.file_size for i in z.infolist()}
    if opf:
        root = ET.fromstring(z.read(opf))
        base = posixpath.dirname(opf)
        items, cover_id = {}, None
        spine = []
        for e in root.iter():
            t = _local(e.tag)
            if t == "title" and not title:
                title = (e.text or "").strip()
            elif t == "creator" and not author:
                author = (e.text or "").strip()
            elif t == "item":
                href = posixpath.normpath(posixpath.join(base, urllib.parse.unquote(e.get("href", ""))))
                items[e.get("id")] = (href, e.get("media-type", ""), e.get("properties") or "")
                if "cover-image" in (e.get("properties") or ""):
                    cover = href
            elif t == "meta" and e.get("name") == "cover":
                cover_id = e.get("content")
            elif t == "itemref":
                spine.append(e.get("idref"))
        order = [items[i][0] for i in spine if i in items and items[i][0] in names]
        if not cover and cover_id in items and items[cover_id][1].startswith("image"):
            cover = items[cover_id][0]
        for href, mt, _ in items.values():
            if mt == "application/x-dtbncx+xml" and href in names:
                try:
                    for e in ET.fromstring(z.read(href)).iter():
                        if _local(e.tag) == "navPoint":
                            src = next((x.get("src", "") for x in e if _local(x.tag) == "content"), "")
                            txt = " ".join((x.text or "") for x in list(e)[0].iter() if _local(x.tag) == "text") if len(e) else ""
                            if txt.strip():
                                toc.add(norm_title(ing.clean(txt)))
                                f = posixpath.normpath(posixpath.join(posixpath.dirname(href), urllib.parse.unquote(src.split("#")[0])))
                                labels.setdefault(f, []).append(ing.clean(txt))
                except ET.ParseError:
                    pass
    if not order:
        order = sorted(n for n in names if n.lower().endswith((".html", ".xhtml", ".htm")))
    blocks = []
    for n in order:
        p = HtmlBlocks(n)
        p.feed(z.read(n).decode("utf-8", "replace"))
        p.close()
        p.flush()
        here = labels.get(n, [])
        if len(here) == 1 and not any(norm_title(b.text) == norm_title(here[0]) for b in p.out[:12] if b.text):
            # the heading is a picture: take its words from the table of contents
            if not any(b.head or b.bold and len(b.text) < 60 for b in p.out[:4] if b.text):
                p.out.insert(0, Block(here[0], "--toc-title--", 2, src=n))
        blocks += p.out + [Block(cls="--file--", src=n)]
    if cover not in names:
        cover = None
    return ing.clean(title), author, cover, blocks, toc, sizes


def read_pdf(path):
    with tempfile.TemporaryDirectory() as tmp:
        out = os.path.join(tmp, "b")
        subprocess.run(["pdftohtml", "-xml", "-i", "-q", "-enc", "UTF-8", path, out], check=False, timeout=600,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        with open(out + ".xml", encoding="utf-8", errors="replace") as f:
            return read_pdf_xml(f.read())


def read_pdf_xml(xml):
    xml = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", xml)
    fonts = {m[1]: (int(m[2]), m[3]) for m in
             re.finditer(r'<fontspec id="(\d+)" size="(-?\d+)" family="([^"]*)"', xml)}
    toc = {norm_title(ing.clean(re.sub(r"<[^>]+>", "", m))) for m in re.findall(r'<item page="\d+">(.*?)</item>', xml)}
    blocks = []
    for pm in re.finditer(r'<page number="(\d+)"[^>]*?height="(\d+)"[^>]*>(.*?)</page>', xml, re.S):
        page, height = int(pm[1]), int(pm[2])
        lines = []
        for m in re.finditer(r'<text top="(-?\d+)" left="(-?\d+)" width="(-?\d+)" height="(-?\d+)" font="(\d+)">(.*?)</text>', pm[3], re.S):
            top, left, width, h = (int(m[i]) for i in range(1, 5))
            raw = m[6]
            text = html.unescape(re.sub(r"<[^>]+>", "", raw))
            if not text.strip() and not text:
                continue
            size, fam = fonts.get(m[5], (0, ""))
            bold = "<b>" in raw or "bold" in fam.lower()
            prev = lines[-1] if lines else None
            if prev and abs(prev["top"] - top) <= max(4, size * .45) and -6 <= left - prev["right"] <= (48 if re.fullmatch(r"\s*[\d/⁄∕½¼¾⅓⅔⅛ ]+\s*", prev["text"]) else max(14, size * 1.2)):
                gap = " " if left - prev["right"] > size * .18 else ""
                prev["text"] += gap + text
                prev["right"] = left + width
                if len(text.strip()) > prev["n"]:
                    prev.update(size=size, fam=fam, bold=bold, n=len(text.strip()))
            elif text.strip():
                lines.append(dict(top=top, left=left, right=left + width, text=text, size=size, fam=fam, bold=bold,
                                  n=len(text.strip())))
        for l in lines:
            t = ing.clean(l["text"])
            if not t or re.search(r"\.indd\b|dtp:", t, re.I) or re.fullmatch(r"[\d\s|.·-]+", t) and (l["top"] > height * .9 or l["top"] < height * .07):
                continue
            fam = re.sub(r"^[A-Z]{6}\+", "", l["fam"])
            blocks.append(Block(t, f"{l['size']}/{fam}/{'b' if l['bold'] else ''}", 0, l["bold"], l["size"], page=page,
                                left=l["left"], top=l["top"], src=str(page)))
        blocks.append(Block(cls="--page--", page=page))
    # running headers and footers repeat on many pages
    seen, offs = collections.defaultdict(set), collections.defaultdict(collections.Counter)
    for b in blocks:
        if b.text and len(b.text) < 70:
            seen[re.sub(r"\d+", "#", b.text)].add(b.page)
            m = re.search(r"^\d+|\d+$", b.text)
            if m:
                offs[re.sub(r"\d+", "#", b.text)][int(m[0][:6]) - b.page] += 1
    pages = max((b.page for b in blocks), default=1)
    common = {t for t, p in seen.items() if len(p) > max(6, pages * .06) and not ing.looks_strong(t.replace("#", "1"))
              and not ing.looks_weak(t) and not SECTION.match(t) and not META.search(t)}
    common |= {t for t, c in offs.items() if len(t) > 3 and sum(c.values()) > 4 and c.most_common(1)[0][1] > .7 * sum(c.values())}
    blocks = [b for b in blocks if not b.text or re.sub(r"\d+", "#", b.text) not in common]
    return blocks, toc


SECTION = re.compile(r"^(?:the )?(?:ingredients?(?: needed| list)?|what you(?:'|’)?(?: wi)?ll? need|you(?:'|’)ll need|you will need|what you need|shopping list)\s*:?$", re.I)
STEPS = re.compile(r"^(?:directions?|instructions?|method|preparation|procedure|steps|what to do|how to make(?: it)?|to make|"
                   r"cooking (?:directions|instructions)|preparation method|here(?:'|’)s how)\s*:?$", re.I)
META = re.compile(r"^(?:\W*)(?:(?:make|serve|yield|serving|portion)s?\b|total\b|(?:prep|cook|bak|active|hands-on|inactive|start to finish|ready in|"
                  r"marinat|chill|cooling|pressur|natural release|time|difficulty|level)\w*\b.{0,14}(?:time|:|\d)|"
                  r"special equipment|equipment\b|per serving|calories|nutrition)", re.I)
NOT_TITLE = re.compile(r"^(?:note|tip|variation|serving suggestion|chef(?:'|’)s|cook(?:'|’)s|nutrition|per serving|calories|page \d|chapter|"
                       r"contents|photo|image|www\.|http|step \d|optional|garnish|topping|for the|for |to serve|to finish|to garnish|to decorate|"
                       r"to assemble|see |step|equipment|makes|serves|yield|servings?|prep|cook time|total|active|©|copyright|"
                       r"ingredients|directions|instructions|method|preparation|lifespan|level|difficulty|time commitment|"
                       r"why this recipe works|before you begin|fig(?:ure)?\.? \d|about the|index|introduction|glossary|advertisement)\b", re.I)
STOP = re.compile(r"^(?:what can go wrong|troubleshooting|recipe stats|overview|why this recipe works|common mistakes?|more recipes|"
                  r"you may also|index)\b", re.I)
NUTR = re.compile(r"^(?:per serving|1 serving:|serving: cal|[\d.]+g (?:sat |total )?fat|[\d.,]+kJ|nutrition|calories|\d+ calories|amount per|each serving|\(?per )|\b\d+\s*(?:cal|calories|kcal)\b.*\b(?:fat|protein|carb)", re.I)


JUNK = re.compile(r"dtp:|\.indd|^#\d|^\W*variations?\b|wine pairing|^(?:white|red|ros[eé]|beer|serve with|pasta shapes)\s*:|^tools?$|^recipe from|"
                  r"^(?:more|other) recipes|^\d+ [A-Z][a-z]+ the |continued|^recipes?$|^kitchen|^shopping|^test kitchen|^good to know|^makeover|^emergency", re.I)


_CH = (r"(?:salads?|soups?|stews?|sandwiches|desserts?|breakfasts?|brunch|lunch|dinners?|appetizers?|starters?|snacks?|sides?|side dishes|breads?|rolls|"
       r"entertaining|entrees|entrées|mains?|main (?:dishes|courses)|vegetables|poultry|meats?|beef|chicken|pork|seafood|fish|fish and seafood|pasta|drinks|"
       r"beverages|sauces|dressings|condiments|basics|cookies|cakes|pies|muffins|scones|biscuits|treats|sweets|vegetarian|pizza|grains|beans|eggs|bars|brownies|"
       r"friends over|the field guide|glazes|toppings|fillings|frostings|accompaniments|crafts|holidays?|party food|more)")
CHAPTER = re.compile(rf"^(?:chapter \w+:?\s*)?{_CH}(?:(?:,? (?:and|&|\+) |, |/){_CH})*$", re.I)


def title_ok(b):
    t = b.text
    if CHAPTER.match(t.strip(" :.")):
        return False
    if b.toc is None or JUNK.search(t) or t.endswith("-") or re.search(r"[A-Za-z] \d{1,3}$", t) and not b.head:
        return False
    if not b.head and re.match(r"\d* ?([A-Za-z]+)", t) and re.match(r"\d* ?([A-Za-z]+)", t)[1].lower() in ing.VERBS and t.split()[-1].islower():
        return False
    if not 3 < len(t) <= 95 or ing.looks_strong(t) or NOT_TITLE.match(t) or META.match(t) or SECTION.match(t) or STEPS.match(t):
        return False
    if t.endswith((".", ",", ";", ":")) and not t.isupper() or not re.search(r"[A-Za-z]{3}", t) or len(t.split()) > 14:
        return False
    if t[0].islower() and not b.head and not re.search(r"[a-z][A-Z]", t) or re.match(r"^\d+[.)]?\s*$", t) or t.startswith(("—", "- ", "(", "•", "*")):
        return False
    words = [w for w in re.findall(r"[A-Za-z’'éèñ]+", t) if len(w) > 3]
    caps = sum(w[0].isupper() for w in words)
    return b.head > 0 or not words or caps / len(words) >= .5


REVERSED = re.compile(rf"^(.{{3,70}}?)\s+[-–]\s*({ing.NUM}(?:\s*(?:to|-|–)\s*{ing.NUM})?)\s*([A-Za-z]+\.?)?(?:\s*[-–,]?\s*(.*))?$")


def unreverse(blocks):
    """'Olive oil - 4 tbsp. - divided' -> '4 tbsp. Olive oil, divided' for books written that way round."""
    hits = []
    for b in blocks:
        if b.text and len(b.text) < 110:
            m = REVERSED.match(ing.strip_bullet(b.text))
            if m and not re.match(r"\d", m[1]) and (not m[3] or m[3].lower().rstrip(".") in ing.UNIT):
                hits.append((b, m))
    if len(hits) < 30:
        return
    styles = collections.Counter(b.cls for b, _ in hits)
    for b, m in hits:
        b.text = f"{m[2]} {m[3] + ' ' if m[3] else ''}{m[1]}" + (f", {m[4].strip(' ()')}" if m[4] else "")
    for b in blocks:
        if b.text and styles[b.cls] > 20:
            b.text = re.sub(r"\s+[-–]\s+((?:as|to|for) \w+.*)$", r", \1", b.text)


def mark_ingredients(blocks, pdf):
    for i in range(len(blocks) - 1):               # '6' / 'tablespoons unsalted butter' as two paragraphs
        a, b = blocks[i], blocks[i + 1]
        if a.text and b.text and re.fullmatch(ing.NUM + rf"(?: ?(?:-|–|to) ?{ing.NUM})?", a.text) and b.text[0].isalpha() \
                and (not pdf or a.cls == b.cls and abs(a.top - b.top) < 30) and ing.looks_strong(f"{a.text} {b.text}"):
            b.text, a.text = f"{a.text} {b.text}", ""
    unreverse(blocks)
    times = collections.Counter(norm_title(b.text) for b in blocks if b.text and len(b.text) < 100)
    for b in blocks:
        if b.text and times[norm_title(b.text)] > 4:
            b.toc = None                           # 'Variations', 'Wine pairings'... never a recipe's name
    stat = collections.defaultdict(lambda: [0, 0])
    for b in blocks:
        if not b.text:
            continue
        b.strong = ing.looks_strong(b.text)
        s = stat[b.cls]
        s[0] += 1
        s[1] += b.strong
    styles = {c for c, (n, s) in stat.items() if n >= 4 and s / n >= (.6 if pdf else .5) and s >= 3}
    if pdf and styles:                             # numbers that start a line of ordinary prose
        for i, b in enumerate(blocks):
            n, st = stat[b.cls]
            if b.strong and n >= 40 and st / n < .16 and sum(stat[c][1] for c in styles) > .6 * sum(v[1] for v in stat.values()):
                b.strong = False
    if pdf:
        for i in range(1, len(blocks) - 1):
            b, p, q = blocks[i], blocks[i - 1], blocks[i + 1]
            if b.strong and p.text and p.cls == b.cls and not p.strong and not q.strong and len(p.text) > 40 \
                    and not p.text.endswith((".", ":", "!")) and not title_ok(p):
                b.strong = False
    for i, b in enumerate(blocks):
        if b.text and (b.strong or b.cls in styles and len(b.text) < 220 and not STEPS.match(b.text)
                       and not SECTION.match(b.text) and not META.match(b.text)
                       and not (pdf and re.match(r"\d+[.)]? [A-Z][a-z]+ ", b.text))):
            b.ing = True
    if pdf:                                        # wrapped lines: "1 large onion," / "finely chopped"
        for i in range(1, len(blocks)):
            b, p = blocks[i], blocks[i - 1]
            if b.ing or not b.text or not p.ing or b.page != p.page or b.cls != p.cls:
                continue
            if len(b.text) < 70 and abs(b.left - p.left) < 40 and 0 < b.top - p.top < 45 and \
                    (b.text[0].islower() or b.text[0] == "(" or p.text.endswith((",", " and", " or")) or ing.looks_weak(b.text)):
                b.ing = True
    # short seasoning lines touching an ingredient: "Salt and pepper"
    for rng in (range(1, len(blocks)), range(len(blocks) - 2, -1, -1)):
        step = 1 if rng.step == 1 else -1
        for i in rng:
            b = blocks[i]
            if b.text and not b.ing and blocks[i - step].ing and ing.looks_weak(b.text) and not (b.head or title_ok(b) and b.cls != blocks[i - step].cls):
                b.ing = True
    return styles


def find_runs(blocks, toc=()):
    """Groups of ingredient lines; a short sub-heading ('For the sauce') may sit between them."""
    runs, i, n = [], 0, len(blocks)
    while i < n:
        if not blocks[i].ing:
            i += 1
            continue
        items, j, gap = [i], i + 1, []
        while j < n:
            b = blocks[j]
            if b.ing:
                items += gap + [j]
                gap = []
            elif not b.text and not b.img or b.img:
                pass
            elif len(gap) < 2 and len(b.text) <= 60 and norm_title(b.text) not in toc and not STEPS.match(b.text) and not META.match(b.text) and not re.match(r"^\d+[.)]?\s", b.text):
                gap.append(j)
            else:
                break
            j += 1
        strong = sum(blocks[k].strong for k in items)
        if strong >= 2 and len(items) >= 3 or strong >= 3:
            runs.append(items)
        i = items[-1] + 1
    return runs


def pick_titles(blocks, runs, toc, pdf):
    """Two passes: guess titles, learn the winning style, then guess again preferring that style."""
    style_count = collections.Counter(b.cls for b in blocks if b.text)
    weight = collections.Counter()
    for b in blocks:
        weight[b.cls] += len(b.text)
    body = weight.most_common(1)[0][0]

    def score(b, dist, win, ftop):
        s = 0.0
        nt = norm_title(b.text)
        if nt in toc:
            s += 6
        if b.head:
            s += 4
        if b.bold:
            s += 1
        if b.text.isupper():
            s += 1
        if pdf and b.cls == body and nt not in toc and not b.text.isupper():
            s -= 5
        s += win.get(b.cls, 0) * 8
        s += min(3, (b.size - ftop) / 4) if pdf else 0
        s -= dist * (.25 if pdf else .3)
        s -= min(2, len(b.text) / 60)
        s += 1.5 if style_count[b.cls] < 3 * len(runs) else -1.5
        return s

    def sweep(win):
        res = []
        prev_end = -1
        for items in runs:
            first = items[0]
            ftop = blocks[first].size
            cand = []
            dist = 0
            for k in range(first - 1, max(prev_end, first - (70 if pdf else 45)), -1):
                b = blocks[k]
                if not b.text:
                    if pdf and b.cls == "--page--" and blocks[first].page - b.page > 1:
                        break
                    continue
                dist += 1 if len(b.text) < 120 else 1.5
                if title_ok(b):
                    cand.append((score(b, dist, win, ftop), k))
            if pdf:                                 # the title is often drawn after the body text
                pg = blocks[first].page
                later = [k for k in range(items[-1] + 1, min(len(blocks), items[-1] + 160)) if blocks[k].page == pg and blocks[k].text
                         and blocks[k].size >= ftop + 5 and title_ok(blocks[k]) and blocks[k].top < blocks[first].top]
                cand += [(score(blocks[k], 3, win, ftop), k) for k in later[:4]]
            # sub-headings inside the run (two recipes back to back) can't be told apart here; keep the best above
            best = max(cand, default=None)
            res.append(best)
            prev_end = items[-1]
        return res

    first = sweep({})
    tally = collections.Counter(blocks[c[1]].cls for c in first if c)
    total = sum(tally.values()) or 1
    second = sweep({c: n / total for c, n in tally.items() if n >= 3})
    tally = collections.Counter(blocks[c[1]].cls for c in second if c)
    total = sum(tally.values()) or 1
    styles = {c for c, n in tally.items() if n / total >= .08 and n >= 3}
    return second, styles


def minutes(text):
    total = 0.0
    for m in re.finditer(rf"({ing.NUM})(?:\s*(?:to|-|–)\s*({ing.NUM}))?\s*(hours?|hrs?|h\b|minutes?|mins?|m\b)", text, re.I):
        v = ing.number(m[2] or m[1]) or 0
        total += v * (60 if m[3].lower().startswith("h") else 1)
    return int(total) or None


SERV = re.compile(r"\b(?:(?:makes|serves|yields?|servings?|serving yields|serving size|portions)\b\s*:?\s*(?:about|approximately|up to|enough for|one|an?)?\s*(?:\d+-inch[^\d(]*\(?)?(\d+)(?:\s*(?:-|–|to)\s*(\d+))?([^.\n|•/]{0,40})|(\d+)(?:\s*(?:-|–|to)\s*(\d+))?\s+servings?)", re.I)


def meta_from(texts):
    out = {"servings": None, "yield": "", "prep": None, "cook": None, "total": None}
    for t in texts:
        if len(t) > 400:
            t = t[-160:] if re.search(r"(?:makes|serves)", t[-160:], re.I) else ""
        if not out["yield"]:
            m = SERV.search(t)
            if m:
                n = int(m[2] or m[1] or m[5] or m[4])
                if 0 < n <= 200:
                    out["yield"] = m[0].strip(" :;,(")[:60]
                    out["servings"] = n
        for k, rx in (("prep", r"(?:prep(?:aration)?|active|hands-on)(?: time)?"), ("cook", r"(?:cook(?:ing)?|bak(?:e|ing)|grill)(?: time)?"),
                      ("total", r"(?:total(?: time)?|start to finish|ready in)")):
            if out[k] is None:
                m = re.search(rx + r"\s*[:/]?\s*((?:(?:about |and |plus )?[\d /.]+(?:(?:to|-|–) ?[\d /.]+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m)\b[ ,]*)+)", t, re.I)
                if m:
                    out[k] = minutes(m[1])
    if not out["total"] and out["prep"] and out["cook"]:
        out["total"] = out["prep"] + out["cook"]
    return out


def join_lines(bs):
    """Re-flow PDF lines into paragraphs / numbered steps."""
    out = []
    prev = None
    for b in bs:
        t = b.text
        new = prev is None or re.match(r"^(?:step )?\d{1,2}[.)]?\s+[A-Z“]", t) or b.cls != prev.cls and (b.bold or prev.bold) and t[0].isupper() \
            or prev.text.endswith((".", "!", ":", ".)")) and t[0].isupper() and (prev.top > b.top and False or len(prev.text) < 38 or b.left - prev.left > 8)
        if new:
            out.append(t)
        else:
            p = out[-1]
            out[-1] = p[:-1] + t if re.search(r"[a-z]-$", p) and t[0].islower() else p + " " + t
        prev = b
    return out


def tidy_steps(texts):
    steps = []
    for t in texts:
        t = re.sub(r"^(?:step )?\d{1,2}\s*[.):]?\s+(?=[A-Z“\"(])", "", t.strip(), flags=re.I)
        t = ing.strip_bullet(t)
        if not t or re.fullmatch(r"(?:step )?\d{1,2}[.):]?", t, re.I):
            continue
        steps.append(t)
    return steps


def nice_title(t):
    t = re.sub(r"\s*\[(?:Image|image|>)\]\s*", " ", t).strip(" .:-–—*|")
    t = re.sub(r"\s*\(?page \d+\)?$", "", t)
    t = re.sub(r"^\d{1,3}[.):]\s+", "", t)
    if sum(bool(re.search(r"[a-z][A-Z]|[A-Z]{2,}[a-z]{1,}", w)) for w in t.split()) >= 1 and not re.search(r"\bM[a]?c[A-Z]", t):
        t = t.lower()                              # small caps that came out as 'BUttERScotch'
    letters = [c for c in t if c.isalpha()]
    if letters and (sum(c.isupper() for c in letters) / len(letters) > (.35 if re.search(r"\b[A-Z]{4,}\b", t) else .6) or sum(c.isupper() for c in letters) <= (t[:1].isupper())):
        small = {"and", "or", "with", "of", "the", "a", "an", "in", "on", "for", "to", "from", "n", "de", "la", "au", "al"}
        ws = t.lower().split()
        t = " ".join(w if i and w in small else "-".join(x[:1].upper() + x[1:] for x in w.split("-")) for i, w in enumerate(ws))
        t = re.sub(r"\b(bbq|blt|diy|bm)\b", lambda m: m[0].upper(), t, flags=re.I)
    return re.sub(r"\s+", " ", t)


def extract(blocks, toc, pdf, image_sizes=None):
    mark_ingredients(blocks, pdf)
    runs = find_runs(blocks, toc)
    if not runs:
        return []
    titles, title_styles = pick_titles(blocks, runs, toc, pdf)
    starts = {t[1] for t in titles if t}
    img_count = collections.Counter(b.img for b in blocks if b.img)
    recipes = []
    i = 0
    while i < len(runs):
        items, title = runs[i], titles[i]
        j = i + 1
        # a second run with no title of its own (cake, then frosting) belongs to the same recipe
        while j < len(runs) and (not pdf or blocks[runs[j][0]].page - blocks[runs[j - 1][-1]].page <= 1) and (titles[j] is None or titles[j][0] < 1.0 and blocks[titles[j][1]].cls not in title_styles):
            j += 1
        if not title:
            i = j
            continue
        groups = runs[i:j]
        tk = title[1]
        end_run = groups[-1][-1]
        limit = len(blocks)
        if j < len(runs):
            limit = titles[j][1] if titles[j] and titles[j][1] > end_run else runs[j][0]
        region, words = [], 0
        for k in range(end_run + 1, limit):
            b = blocks[k]
            if k == tk:
                continue
            if b.text:
                nt = norm_title(b.text)
                if words > 20 and STOP.match(b.text):
                    break
                if k in starts or (b.cls in title_styles or b.head and nt in toc) and title_ok(b) and words > 12 and not STEPS.match(b.text):
                    break
                if b.cls in title_styles and title_ok(b) and nt in toc:
                    break
                region.append(b)
                words += len(b.text.split())
                if words > 1400:
                    break
            elif b.cls == "--page--" and words > 25 and b.page - blocks[end_run].page >= 1:
                break
        ings = []
        for g in groups:
            for k in g:
                b = blocks[k]
                if not b.text or k == tk:
                    continue
                t = ing.strip_bullet(b.text)
                if b.ing:
                    if pdf and ings and ings[-1][0] == "i" and not b.strong and (
                            t[0].islower() or t[0] == "(" or ings[-1][1].endswith((",", " and", " or"))):
                        ings[-1][1] += " " + t
                    else:
                        ings.append(["i", t])
                elif not SECTION.match(t):
                    ings.append(["h", t.strip(":").strip()])
        while ings and ings[-1][0] == "h":
            ings.pop()
        between = []
        for a, b2 in zip(groups, groups[1:]):
            between += [blocks[k] for k in range(a[-1] + 1, b2[0]) if blocks[k].text]
        before = [blocks[k] for k in range(tk + 1, groups[0][0]) if blocks[k].text] if tk < groups[0][0] else []
        body = [b for b in between + region if b.text]
        metas = [b.text for b in before + body]
        meta = meta_from(metas)
        body = [b for b in body if not (STEPS.match(b.text) or SECTION.match(b.text) or len(b.text) < 90 and META.match(b.text))]
        texts = join_lines(body) if pdf else [b.text for b in body]
        nutrition = " ".join(t for t in texts if NUTR.search(t))[:400]
        steps = tidy_steps([t for t in texts if not NUTR.search(t)])
        intro_b = [b for b in before if not META.match(b.text) and not SECTION.match(b.text) and not STEPS.match(b.text)]
        intro = join_lines(intro_b) if pdf else [b.text for b in intro_b]
        same = {norm_title(nice_title(blocks[tk].text))}
        steps = [x for x in steps if norm_title(nice_title(x)) not in same and not (len(x) < 45 and re.search(r"[A-Za-z] \d{1,3}$", x))]
        while steps and len(steps[-1].split()) <= 7 and not steps[-1].endswith((".", "!", ")")) and len(steps) > 1:
            steps.pop()                            # next recipe's heading, photo credits
        # some books put the method above the ingredients
        desc = " ".join(t for t in intro if len(t) > 25)
        # every title style should read as a name: join a two-line PDF title
        name = blocks[tk].text
        if pdf:
            for k in (tk + 1, tk + 2):
                if k < len(blocks) and blocks[k].text and blocks[k].cls == blocks[tk].cls and 0 < blocks[k].top - blocks[tk].top < blocks[tk].size * 4 \
                        and len(name) < 50 and not blocks[k].ing and abs(blocks[k].left - blocks[tk].left) < 250:
                    name += " " + blocks[k].text
                else:
                    break
            k = tk - 1
            if k >= 0 and blocks[k].text and blocks[k].cls == blocks[tk].cls and 0 < blocks[tk].top - blocks[k].top < blocks[tk].size * 2.2 \
                    and len(name) < 50 and k not in starts:
                name = blocks[k].text + " " + name
            desc = re.sub(r"^" + re.escape(name[len(blocks[tk].text):].strip()) + r"\s*", "", desc) if name != blocks[tk].text else desc
        img = None
        if not pdf:
            for k in list(range(tk - 1, max(-1, tk - 4), -1)) + list(range(tk, min(limit, end_run + 60))):
                b = blocks[k]
                if b.cls == "--file--" and k < tk:
                    break
                if b.img and img_count[b.img] == 1 and (image_sizes or {}).get(b.img, 0) > 12000:
                    img = b.img
                    break
        if not pdf:
            p = next((blocks[k] for k in range(tk - 1, max(-1, tk - 4), -1) if blocks[k].text), None)
            q = next((blocks[k] for k in range(tk + 1, min(len(blocks), tk + 4)) if blocks[k].text), None)
            if p and len(p.text) < 70 and not p.ing and (p.head or title_ok(p)) and \
                    (re.match(r"(?:with|and|in|on|over)\b|&", name, re.I) or p.cls == blocks[tk].cls and re.search(r"(?:,|\b(?:and|with|in|of))$", p.text, re.I)):
                name = p.text + " " + name
            elif q and q.text and re.match(r"(?:with|and|in|on|over|&)\b", q.text, re.I) and len(q.text) < 70 and not q.ing and (q.head or q.cls == blocks[tk].cls or title_ok(q)):
                name += " " + q.text
                desc = desc.removeprefix(q.text).strip()
        recipes.append(dict(title=nice_title(name), ingredients=ings, steps=steps, description=desc[:1500], image=img,
                            nutrition=nutrition, page=blocks[tk].page or None, score=title[0], **meta))
        i = j
    return [r for r in (finish(r) for r in recipes) if r]


def finish(r):
    n = [t for k, t in r["ingredients"] if k == "i"]
    words = sum(len(s.split()) for s in r["steps"])
    if len(n) < 2 or len(n) > 70 or words < 12 and len(r["description"].split()) < 25 or not r["title"]:
        return None
    if len(r["title"]) < 4 or r["score"] < -6:
        return None
    if words < 12 and r["description"]:
        r["steps"], r["description"], words = [r["description"]], "", len(r["description"].split())
    cooking = {m.lower() for s in r["steps"] for m in re.findall(r"\b(?:" + COOKY + r")\b", s, re.I)}
    units = sum(bool(ing.parse(t)["unit"]) for t in n)
    if len(cooking) < 2 and len(n) > 3 or not cooking or not units and len(n) < 4:
        return None
    r["review"] = bool(len(n) < 3 or r["score"] < 1 or words > 1100 or len(n) > 35)
    return r


COOKY = ("heat|preheat|bake|stir|mix|combine|whisk|cook|add|pour|place|beat|boil|simmer|blend|grill|roast|fry|serve|toss|spread|"
         "sprinkle|knead|chop|season|melt|refrigerate|chill|fold|sift|arrange|put")


def book_recipes(path):
    ext = path.rsplit(".", 1)[-1].lower()
    if ext == "epub":
        title, author, cover, blocks, toc, sizes = read_epub(path)
        if not any(b.text for b in blocks):
            raise ValueError("No readable text in this ebook (it may be locked or pictures only).")
        return dict(title=title, author=author, cover=cover, recipes=extract(blocks, toc, False, sizes))
    if ext == "pdf":
        blocks, toc = read_pdf(path)
        if sum(len(b.text) for b in blocks) < 2000:
            raise ValueError("This PDF is scanned pictures with no readable text, so recipes can't be pulled out automatically.")
        return dict(title="", author="", cover=None, recipes=extract(blocks, toc, True))
    raise ValueError(f"CookTracker can read EPUB and PDF cookbooks, not .{ext}.")
