"""Recipes: saving, searching, sorting into categories."""
import datetime as dt
import hashlib
import json
import re

from . import db
from . import ingredients as ing

CATEGORIES = ["Main", "Breakfast", "Soup", "Salad", "Side", "Bread", "Dessert", "Snack", "Sauce", "Drink"]
W = lambda s: re.compile(r"\b(?:" + s + r")", re.I)
CAT_RULES = [
    ("Drink", W(r"smoothie|milkshake|shake\b(?! (?:&|and) bake)|lemonade|cocktail|punch\b|latte|margarita|sangria|iced tea|hot chocolate|hot cocoa|eggnog$|spritzer|mojito|cider$|martini|daiquiri|limeade|coffee$|tea$")),
    ("Sauce", W(r"(?:[\w'’-]+ )*(?:sauce|glaze|frosting|icing|dressing|vinaigrette|marinade|rub|aioli|mayonnaise|ketchup|gravy|chutney|relish|jam|jelly|syrup|seasoning|pesto|buttercream|topping|filling|spread|butter|stock|broth|preserves|compote|ganache|rémoulade|pastry cream|brine|salsa verde|chimichurri)$")),
    ("Breakfast", W(r"pancake|waffle|french toast|omelet|frittata|granola|oatmeal(?! (?:cook|bread|bar|rais|rye|batter|stout))|scrambled|breakfast|muffin|scone|crêpe|crepe|egg bake|benedict|hotcake|hash\b|quiche|porridge|huevos|shakshuka|doughnut|donut|bagel|danish|strata\b")),
    ("Dessert", W(r"cake(?!d)(?!s? with (?:crab|salmon|fish))|cupcake|cookie|brownie|pie\b(?<!pot pie)(?<!shepherd’s pie)|tart\b|tartlet|pudding|ice cream|sorbet|cheesecake|fudge|candy|cobbler|crisp\b|mousse|dessert|biscotti|macaroon|blondie|torte|custard|brûlée|brulee|meringue|truffle|gelato|granita|popsicle|pavlova|cannoli|strudel|turnover|éclair|sundae|parfait|trifle|shortbread|chocolate|bars?\b(?! cupcakes)|fritter|baklava|panna cotta|tiramisu|florentine|s’more|whoopie|gingerbread|clafoutis|profiterole|flan\b|shortcake|marshmallow|caramel|toffee|brittle|lollipop|lace cook")),
    ("Soup", W(r"soup|stew|chowder|chili\b(?!.*(?:sauce|rub|fries|powder|shrimp|chicken|dog))|bisque|gumbo|minestrone|ramen|pho\b|borscht|gazpacho|avgolemono|bouillabaisse")),
    ("Salad", W(r"salad|slaw|coleslaw|tabbouleh|fattoush|panzanella")),
    ("Bread", W(r"bread\b(?<!shortbread)(?!ed)(?! pudding| salad| crumb| bowl)|biscuit|(?<!egg )(?<!spring )(?<!lobster )rolls?\b|baguette|focaccia|naan|ciabatta|pretzel|cornbread|brioche|buns?\b|flatbread|sourdough|pizza (?:dough|crust)|loaf$(?<!meatloaf)|loaves|challah|pita\b|tortillas$|rye\b|dough$|breadstick|popover|croissant|crackers")),
    ("Snack", W(r"dip\b|hummus|nachos|popcorn|guacamole|salsa|party mix|snack|wings|bruschetta|crostini|canapé|deviled egg|potato skins|appetizer|crisps|chips|poppers|jerky|trail mix|chex mix|queso|spiced nuts|energy b")),
]
MEATY = W(r"chicken|beef|pork|turkey|lamb|steak|fish|salmon|shrimp|prawn|tuna|cod\b|halibut|sausage|ham\b|(?:pot |chuck |rib |rump |sirloin |sunday )roast\b|roast (?:goose|duck)|ribs|meatball|meatloaf|burger|pasta|spaghetti|lasagna|lasagne|noodle|enchilada|taco|burrito|casserole|pizzas?\b(?! (?:dough|crust|sauce))|curry|stir-fr|risotto|panini|sandwich|tofu|scallop|mussel|crab|lobster|duck|veal|brisket|bratwurst|kabob|kebab|fajita|quesadilla|gnocchi|ravioli|linguine|fettuccine|macaroni|mac and cheese|pot pie|shepherd|stroganoff|goulash|paella|penne|rigatoni|orecchiette|tagliatelle|tilapia|sea bass|trout|jambalaya|calzone|hot dog|sub\b|subs\b|stuffed pepper|bean curd|dumpling|chops?\b|goose|quail|venison|tenderloin|squid|clams?\b")
LOAF = re.compile(r"\b(?:bread|focaccia|foccacia|ciabatta|baguettes?|brioche|challah|sourdough|(?:sandwich|hamburger|hot dog|burger) (?:buns?|rolls?))$", re.I)
SIDE = W(r"potato|rice\b|beans?\b|carrot|asparagus|broccoli|cauliflower|brussels|corn\b|squash|zucchini|spinach|kale|greens|couscous|quinoa|polenta|cabbage|beet|eggplant|mushroom|peas\b|fennel|artichoke|vegetable|bulgur|farro|stuffing|chard|pilaf|onion|tomato|pepper|lentil|chickpea|olive|celery|okra|barley|turnip|parsnip|leek")


def categorize(title, ingredients):
    t = title.replace("'", "’")
    if LOAF.search(t) and not re.search(r" (?:with|and|on|in|over|&) |\b(?:chicken|beef|pork|turkey|sausage|ham|tuna|taco|pizza|monkey|sweet)\b", t, re.I):
        return "Bread"                                                     # "Sandwich Bread" and "Casserole Bread" aren't dinner
    meat = bool(MEATY.search(t))
    for cat, rx in CAT_RULES:
        if cat == "Sauce" and re.search(r" (?:with|in|and|over|&) ", t, re.I) and meat:
            continue
        if rx.search(t):
            if cat in ("Dessert", "Snack", "Bread", "Breakfast") and meat and not re.search(r"cookie|cupcake|dessert|ice cream|cheesecake|breakfast|quiche|omelet|frittata", t, re.I):
                return "Main"
            return cat
    if meat:
        return "Main"
    names = " ".join(x for k, x in ingredients if k == "i").lower()
    if re.search(r"sugar|chocolate", names) and re.search(r"flour|cream|butter", names) and not re.search(r"garlic|onion|chicken|beef|broth", names):
        return "Dessert"
    if re.search(r"\b(?:chicken|beef|pork|turkey|lamb|salmon|shrimp|sausage|fish fillets|steak)\b(?! (?:broth|stock|base|bouillon))", names):
        return "Main"
    return "Side" if SIDE.search(t) else "Main" if len([1 for k, _ in ingredients if k == "i"]) > 7 else "Side"


def auto_tags(title, ingredients, steps, book=""):
    names = " ".join(x for k, x in ingredients if k == "i").lower()
    body = (title + " " + " ".join(steps)).lower()
    tags = []
    for tag, rx in (("Slow cooker", r"slow[- ]cooker|crock-?pot"), ("Instant Pot", r"instant pot|pressure cook|ninja foodi|natural(?:ly)? release|quick[- ]release"),
                    ("Grill", r"\bgrill(?:ed)?\b(?! pan)|barbecue grill|charcoal"), ("Panini press", r"panini (?:press|grill)"),
                    ("Skillet", r"skillet"), ("Dutch oven", r"dutch oven"), ("No-bake", r"no[- ]bake")):
        if re.search(rx, body):
            tags.append(tag)
    cannabis = re.search(r"cannab", names + " " + title.lower() + " " + book.lower())
    if cannabis:
        tags.append("Cannabis")
    for tag, rx in (("Chicken", r"\bchicken\b(?! (?:broth|stock|base|bouillon))"), ("Beef", r"\b(?:beef|steak)\b(?! (?:broth|stock|base|bouillon|sauce))"),
                    ("Pork", r"\b(?:pork|ham|bacon|prosciutto)\b"), ("Turkey", r"\bturkey\b"), ("Lamb", r"\blamb\b"),
                    ("Seafood", r"\b(?:salmon|shrimp|prawns?|tuna|cod|tilapia|halibut|scallops?|crab|lobster|clams?|mussels?|trout|sea bass|fish fillets?|squid)\b"),
                    ("Pasta", r"\b(?:pasta|spaghetti|penne|linguine|fettuccine|macaroni|lasagn[ae]|rigatoni|orzo|noodles)\b")):
        if re.search(rx, names):
            tags.append(tag)
    return tags


def fingerprint(title, ingredients):
    t = re.sub(r"[^a-z0-9]", "", title.lower())
    i = re.sub(r"[^a-z0-9]", "", "".join(x for k, x in ingredients if k == "i").lower())[:160]
    return hashlib.sha1(f"{t}|{i}".encode()).hexdigest()


def _int(v, hi=100000):
    try:
        v = int(float(v))
    except (TypeError, ValueError):
        return None
    return v if 0 < v <= hi else None


def normalise(d):
    """Accept a recipe from the editor, an ebook or a web page and make it safe to store."""
    def text(v, n):
        return re.sub(r"[\x00-\x08\x0b-\x1f]", "", str(v or "")).strip()[:n]
    ings = []
    for x in (d.get("ingredients") or [])[:200]:
        kind, t = (x[0], x[1]) if isinstance(x, (list, tuple)) and len(x) == 2 else ("i", x)
        t = ing.clean(text(t, 500))
        if t:
            ings.append(["h" if kind == "h" else "i", t])
    steps = [t for t in (text(s, 6000) for s in (d.get("steps") or [])[:200]) if t]
    title = text(d.get("title"), 200)
    if not title:
        raise ValueError("A recipe needs a title.")
    url = text(d.get("url"), 1000)
    if url and not re.match(r"https?://", url):
        url = ""
    image = text(d.get("image"), 1000)
    cat = d.get("category") if d.get("category") in CATEGORIES else categorize(title, ings)
    tags = d.get("tags")
    tags = [text(t, 40) for t in tags if text(t, 40)][:20] if isinstance(tags, list) else auto_tags(title, ings, steps, d.get("source_name") or "")
    return dict(title=title, description=text(d.get("description"), 3000), **{"yield": text(d.get("yield"), 100)},
                servings=_int(d.get("servings"), 500), prep=_int(d.get("prep")), cook=_int(d.get("cook")), total=_int(d.get("total")),
                category=cat, tags=json.dumps(tags, ensure_ascii=False), ingredients=json.dumps(ings, ensure_ascii=False),
                steps=json.dumps(steps, ensure_ascii=False), nutrition=text(d.get("nutrition"), 1000), notes=text(d.get("notes"), 5000),
                image=image or None, url=url, source_name=text(d.get("source_name"), 200))


def index(c, rid):
    r = c.execute("SELECT title,ingredients,tags,category,source_name FROM recipes WHERE id=?", (rid,)).fetchone()
    c.execute("DELETE FROM recipe_search WHERE rowid=?", (rid,))
    c.execute("INSERT INTO recipe_search(rowid,title,ingredients,tags,source) VALUES(?,?,?,?,?)",
              (rid, r[0], " \n".join(x for _, x in json.loads(r[1])), " ".join(json.loads(r[2])) + " " + (r[3] or ""), r[4] or ""))


def insert(c, data, **extra):
    row = {**data, **extra}
    row["fingerprint"] = fingerprint(row["title"], json.loads(row["ingredients"]))
    cols = list(row)
    q = f"INSERT INTO recipes({','.join(chr(34) + k + chr(34) for k in cols)}) VALUES({','.join('?' * len(cols))})"
    rid = c.execute(q, [row[k] for k in cols]).lastrowid
    index(c, rid)
    return rid


def update(rid, d):
    cur = db.one("SELECT * FROM recipes WHERE id=?", rid)
    if not cur:
        raise KeyError
    quick = {"favorite", "rating", "notes", "review"}
    if set(d) <= quick:
        row = {k: (str(v or "")[:5000] if k == "notes" else max(0, min(5, int(v or 0)))) for k, v in d.items()}
    else:
        base = {**cur, "ingredients": json.loads(cur["ingredients"]), "steps": json.loads(cur["steps"]), "tags": json.loads(cur["tags"])}
        row = normalise({**base, **d})
        row.update(edited=1, review=0)
        if cur["source"] != "manual":
            row["source_name"], row["url"] = cur["source_name"], cur["url"]
            if cur["source"] == "book":
                row["image"] = cur["image"]
    with db.tx() as c:
        c.execute("UPDATE recipes SET " + ",".join(f'"{k}"=?' for k in row) + " WHERE id=?", [*row.values(), rid])
        index(c, rid)
    return get(rid)


def shape(r, full=False):
    r = dict(r)
    r["tags"] = json.loads(r.get("tags") or "[]")
    r["has_image"] = bool(r.get("image"))
    if r.get("image") and not r["image"].startswith("http"):
        r["image"] = f"/img/{r['id']}"
    if full:
        r["ingredients"] = json.loads(r["ingredients"])
        r["steps"] = json.loads(r["steps"])
        r["page_image"] = bool(r.get("page") and r.get("book_id"))
    r.pop("fingerprint", None)
    return r


def get(rid):
    r = db.one("SELECT * FROM recipes WHERE id=? AND hidden=0", rid)
    if not r:
        raise KeyError
    return shape(r, True)


def fts_query(q):
    words = re.findall(r"[\w’']+", q)[:10]
    return " ".join('"' + w.replace('"', "") + '"*' for w in words)


def search(q="", category="", book=None, source="", tag="", favorite=False, review=False, maxtime=None, sort="", page=1, size=48, **_):
    where, args, frm = ["r.hidden=0"], [], "recipes r"
    order = f"r.favorite DESC, r.image IS NULL, (r.id*7919+{dt.date.today().toordinal() * 613})%10007"   # a fresh selection each day
    f = fts_query(q or "")
    if f:
        frm = "recipe_search s JOIN recipes r ON r.id=s.rowid"
        where.append("recipe_search MATCH ?")
        args.append(f)
        order = "bm25(recipe_search, 12, 2, 3, 1), r.title COLLATE NOCASE"
    for col, v in (("r.category", category), ("r.book_id", book), ("r.source", source)):
        if v:
            where.append(f"{col}=?")
            args.append(v)
    if tag:
        where.append("EXISTS(SELECT 1 FROM json_each(r.tags) WHERE value=?)")
        args.append(tag)
    if favorite:
        where.append("r.favorite=1")
    if review:
        where.append("r.review=1")
    if maxtime:
        where.append("r.total IS NOT NULL AND r.total<=?")
        args.append(int(maxtime))
    order = {"new": "r.id DESC", "title": "r.title COLLATE NOCASE", "quick": "r.total IS NULL, r.total, r.title", "random": "random()"}.get(sort, order)
    w = " AND ".join(where)
    total = db.one(f"SELECT count(*) n FROM {frm} WHERE {w}", *args)["n"]
    cols = "r.id,r.title,r.book_id,r.source,r.source_name,r.category,r.tags,r.image,r.favorite,r.rating,r.total,r.servings,r.review"
    page = max(1, int(page))
    got = db.rows(f"SELECT {cols} FROM {frm} WHERE {w} ORDER BY {order} LIMIT ? OFFSET ?", *args, size, (page - 1) * size)
    return {"total": total, "page": page, "pages": max(1, -(-total // size)), "recipes": [shape(r) for r in got]}


def delete(rid):
    """Ebook recipes are hidden, not erased, so a re-scan of the book doesn't bring them back."""
    with db.tx() as c:
        r = c.execute("SELECT source FROM recipes WHERE id=?", (rid,)).fetchone()
        if not r:
            raise KeyError
        c.execute("DELETE FROM plan WHERE recipe_id=?", (rid,))
        c.execute("DELETE FROM recipe_search WHERE rowid=?", (rid,))
        c.execute("UPDATE recipes SET hidden=1 WHERE id=?" if r[0] == "book" else "DELETE FROM recipes WHERE id=?", (rid,))
