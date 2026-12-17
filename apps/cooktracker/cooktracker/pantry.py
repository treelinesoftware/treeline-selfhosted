"""The pantry, and which recipes can be made from it.

Recipes name the same food many ways. canon() boils a name down to the plain food; needs() and gives() then say which
stand-ins are fair: any kind of chicken will do for "chicken", but chicken breast won't do for wings, and coconut milk is not milk.
"""
import datetime as dt
import json
import re
import threading
from functools import lru_cache

from . import db
from . import ingredients as ing

# words that don't change what you'd take off the shelf
PLAIN = set("""fresh freshly organic free-range boneless skinless skin-on bone-in lean extra-lean low-sodium reduced-sodium lower-sodium
low-salt no-salt-added sodium-free unsalted salted low-fat lowfat reduced-fat nonfat non-fat fat-free full-fat part-skim light lite regular
pure plain natural sharp mild extra-sharp squeezed firm-ripe ripe tart raw squeeze chilled grated shredded shaved sliced slivered chopped
diced cubed crumbled crushed minced whisked beaten softened melted toasted roasted unroasted sifted rinsed drained packed loosely tightly
baby mini large medium small thick-cut thin-cut center-cut whole-milk canned tinned jarred old-fashioned quick-cooking unbleached
all-natural hearty rustic cold hot warm your favorite favourite undiluted condensed unsweetened distilled extra-virgin virgin quality
good-quality imported domestic freshly-squeezed store-bought homemade additional extra deveined uncooked cooked leftover day-old stemmed
trimmed halves half pieces piece chunk chunks strips strip wedge wedges flat leaf flat-leaf italian-style kosher""".split())
KEEP = {"condensed milk", "sweetened condensed milk", "hot sauce", "hot dog", "hot dog bun", "unsweetened chocolate", "roasted red pepper", "light corn syrup",
        "kosher salt", "crushed red pepper", "half-and-half", "italian seasoning", "baby back rib", "hot pepper sauce", "virgin diet", "bay leaf"}
HERBS = set("basil thyme rosemary sage oregano dill tarragon marjoram mint parsley cilantro chive".split())
SPICES = set("""cinnamon cumin nutmeg clove allspice coriander cardamom turmeric ginger mustard paprika cayenne fennel mace anise
sumac fenugreek""".split())
# kinds of one food that swap for each other without a second thought
KINDS = {
    "onion": "red yellow white sweet vidalia brown spanish", "potato": "red russet yukon gold baking idaho white new waxy fingerling yellow all-purpose",
    "tomato": "cherry plum roma grape beefsteak campari vine-ripened vine heirloom red", "mushroom": "cremini white button portobello shiitake brown bella wild oyster",
    "rice": "white long-grain long grain basmati jasmine short-grain medium-grain brown", "milk": "whole 2% 1% skim semi-skimmed fat full-cream",
    "apple": "granny smith gala fuji honeycrisp golden delicious red green mcintosh cooking", "yogurt": "greek vanilla-free", "egg": "brown white farm",
    "broccoli": "floret crown", "lettuce": "romaine iceberg bibb boston green red butter", "cabbage": "green red savoy", "cucumber": "english persian kirby",
    "carrot": "peeled", "celery": "rib stalk heart", "lemon": "meyer", "butternut squash": "", "bacon": "applewood smoked turkey-free", "cabbage head": "",
    "cheddar cheese": "white yellow orange aged", "bell pepper": "red green yellow orange sweet", "breadcrumb": "dry dried panko seasoned italian white",
    "olive": "black green kalamata pitted", "raisin": "golden dark seedless", "spinach": "frozen", "corn": "frozen kernel", "pea": "frozen green", "shrimp": "jumbo frozen",
    "bread": "white sandwich wheat whole-wheat", "ham": "deli smoked black forest", "honey": "clover raw", "walnut": "", "pecan": "", "almond": "blanched whole",
    "wine": "dry", "sherry": "dry", "banana": "", "garlic": "cloves head", "yeast": "active dry instant rapid-rise",
}
KIND = {k: set(v.split()) for k, v in KINDS.items()}
SAME = {
    "vegetable oil": "oil|canola oil|sunflower oil|safflower oil|corn oil|grapeseed oil|cooking oil|neutral oil|peanut oil|rapeseed oil|oil frying|vegetable oil deep-frying",
    "chicken broth": "chicken stock|chicken bouillon|chicken bouillon cube", "beef broth": "beef stock|beef bouillon|beef bouillon cube", "vegetable broth": "vegetable stock",
    "whole-wheat flour": "whole wheat flour|wholemeal flour", "all-purpose flour": "flour|white flour|plain flour", "red pepper flake": "crushed red pepper|crushed red pepper flake|chili flake|chile flake|hot pepper flake|dried red pepper flake",
    "bell pepper": "red pepper|green pepper|yellow pepper|orange pepper|capsicum", "jalapeno": "jalapeno pepper|jalapeno chile|jalapeno chili|jalapeño|jalapeño pepper|jalapeño chile",
    "cayenne": "cayenne pepper", "cider vinegar": "apple cider vinegar", "rice vinegar": "rice wine vinegar", "white vinegar": "vinegar",
    "cocoa powder": "cocoa|cocoa powder unsweetened|dutch-process cocoa powder|dutch-processed cocoa powder", "parmesan cheese": "parmesan|parmigiano-reggiano|parmigiano-reggiano cheese|parmigiano reggiano|parmesan-reggiano cheese",
    "mozzarella cheese": "mozzarella|fresh mozzarella", "cheddar cheese": "cheddar", "feta cheese": "feta", "ricotta cheese": "ricotta", "swiss cheese": "swiss", "mascarpone cheese": "mascarpone", "monterey jack cheese": "monterey jack",
    "goat cheese": "chevre", "heavy cream": "cream|whipped cream|single cream|thickened cream", "breadcrumb": "bread crumb|panko|panko breadcrumb|panko bread crumb", "chickpea": "garbanzo bean|garbanzo",
    "baking soda": "bicarbonate soda", "cream of tartar": "cream tartar", "mayonnaise": "mayo", "ketchup": "tomato ketchup|catsup", "soy sauce": "soya sauce|tamari",
    "oats": "rolled oats|oat|oatmeal|quick oats", "maple syrup": "", "tomato paste": "tomato puree concentrate", "diced tomato": "chopped tomato can|canned tomato|stewed tomato|tinned tomato",
    "chocolate chip": "semisweet chocolate chip|dark chocolate chip|milk chocolate chip|bittersweet chocolate chip", "dark chocolate": "semisweet chocolate|bittersweet chocolate|chocolate", "icing sugar": "powdered sugar|confectioners' sugar",
    "dijon mustard": "dijon", "ground beef": "ground chuck|ground round|ground sirloin|hamburger|hamburger meat|beef mince|minced beef", "green onion": "scallion", "peanut butter": "creamy peanut butter|smooth peanut butter|crunchy peanut butter|chunky peanut butter",
    "salmon": "salmon fillet|salmon steak", "pork chop": "pork loin chop", "shrimp": "prawn|king prawn", "zucchini": "courgette", "eggplant": "aubergine", "italian sausage": "sweet italian sausage|hot italian sausage", "barbecue sauce": "bbq sauce",
    "hot sauce": "hot pepper sauce|tabasco|tabasco sauce|louisiana hot sauce", "cooking spray": "nonstick cooking spray|cooking oil spray|non-stick cooking spray|vegetable cooking spray|nonstick spray|olive oil cooking spray",
    "yogurt": "greek yogurt", "lemon": "lemon zest|lemon peel|lemon rind|lemon juice", "lime": "lime zest|lime juice", "orange": "orange zest|orange peel|orange rind", "shortening": "vegetable shortening|crisco",
    "hamburger bun": "burger bun", "flour tortilla": "tortilla", "green bean": "string bean|haricot vert", "egg": "egg wash", "white wine": "", "chili powder": "chilli powder|chile powder",
    "macaroni": "elbow macaroni|elbow pasta", "cannellini bean": "white kidney bean|white bean|great northern bean",
}
ALIAS = {a: k for k, v in SAME.items() for a in v.split("|") if a}
# a plain word on the shelf covers these more exact ones, and these cover the plain word when a recipe isn't fussy
FAMILY = {
    "chicken": "chicken breast half|chicken breast|chicken thigh|chicken leg|chicken drumstick|chicken wing|chicken tender|chicken tenderloin|chicken cutlet|rotisserie chicken|chicken breast tender|chicken meat|chicken part|whole chicken|chicken breast cutlet",
    "beef": "ground beef|beef stew meat|beef chuck roast|chuck roast|beef sirloin|beef tenderloin|stewing beef|beef brisket|roast beef|beef chuck|beef roast",
    "steak": "flank steak|skirt steak|sirloin steak|ribeye steak|rib-eye steak|strip steak|round steak|top sirloin steak|beef steak",
    "pork": "pork chop|pork loin|pork tenderloin|pork shoulder|pork butt|ground pork|pork loin roast", "turkey": "ground turkey|turkey breast|deli turkey|turkey breast cutlet", "lamb": "ground lamb|lamb chop|lamb shoulder|leg lamb|lamb leg",
    "sausage": "italian sausage|breakfast sausage|pork sausage|smoked sausage|bulk sausage|chorizo|andouille sausage|kielbasa|chicken sausage|bulk pork sausage",
    "pasta": "spaghetti|penne|penne pasta|linguine|fettuccine|macaroni|rigatoni|rotini|fusilli|farfalle|bow tie pasta|ziti|angel hair pasta|orecchiette|bucatini|tagliatelle|pappardelle|orzo|pasta shell|cavatappi|spaghettini|capellini|gemelli|campanelle",
    "cheese": "cheddar cheese|mozzarella cheese|swiss cheese|monterey jack cheese|provolone cheese|colby cheese|american cheese|gruyere cheese|gouda cheese|pepper jack cheese|colby jack cheese|fontina cheese|mexican blend cheese|mexican cheese blend",
    "fish": "salmon|cod|tilapia|halibut|haddock|trout|white fish|fish fillet|white fish fillet|cod fillet|tilapia fillet|snapper|halibut fillet",
    "bean": "black bean|kidney bean|pinto bean|cannellini bean|navy bean|red kidney bean", "nut": "walnut|pecan|almond|cashew|hazelnut|peanut|mixed nut",
    "lettuce": "romaine|mixed green|salad green|mixed salad green", "berry": "strawberry|blueberry|raspberry|blackberry|mixed berry", "noodle": "egg noodle|ramen noodle|rice noodle|udon noodle|wide egg noodle",
    "bread": "italian bread|french bread|sourdough bread|baguette|ciabatta|sourdough|crusty bread|toast|bread slice", "broth": "chicken broth|beef broth|vegetable broth", "juice": "orange juice|apple juice",
    "tomato": "diced tomato|whole tomato|san marzano tomato", "wine": "white wine|red wine", "jam": "strawberry jam|raspberry jam|apricot jam|blackberry jam", "mustard": "dijon mustard|yellow mustard|whole-grain mustard|brown mustard|spicy brown mustard",
}
PARENT = {}
for _p, _v in FAMILY.items():
    for _k in _v.split("|"):
        PARENT.setdefault(_k, _p)
ONE_WAY = {"tomato", "bean", "nut", "juice", "cheese", "wine", "mustard"}        # "beans" covers black beans, but chickpeas aren't always "beans"
NOT_FOOD = re.compile(r"^(?:garnish|leaf|also needed|item|item\b.*|sauce|filling|topping|dough|for |cook in|you |directions?)$")
OPTIONAL = re.compile(r"\boptional\b|\b(?:for|to) (?:garnish|serv|decorat|dust|greas)|\bif desired\b|\bgarnish\b", re.I)


@lru_cache(maxsize=40000)
def canon(k):
    """'boneless skinless chicken breast half' -> 'chicken breast'."""
    k = k.lower().strip()
    if re.search(r"\bsalt\b", k) and re.search(r"\bpepper\b", k):
        return "salt and pepper"
    if k in KEEP:
        return ALIAS.get(k, k)
    if k in ALIAS:
        return ALIAS[k]
    words = [w for w in k.split() if w not in PLAIN] or k.split()
    words[-1] = ing.singular(words[-1])
    if len(words) > 1 and words[-1] in ("leaf", "sprig", "flake", "weed", "stem") and words[-2] in HERBS:
        words.pop()
    last = words[-1]
    if last in HERBS and set(words[:-1]) <= {"dried", "ground", "thai", "curly", "italian", "flat"}:
        return last
    if len(words) == 2 and words[0] == "ground" and last in SPICES or last in ("cinnamon", "stick") and "cinnamon" in words:
        return "cinnamon" if "cinnamon" in words else ALIAS.get(last, last)
    if last == "salt" and len(words) <= 3 and not set(words) & {"garlic", "onion", "celery", "seasoned", "curing", "epsom"}:
        return "salt"
    if last == "pepper" and set(words) <= {"black", "ground", "cracked", "white", "coarse", "pepper"}:
        return "black pepper"
    out = " ".join(words)
    out = ALIAS.get(out, out)
    for n in (2, 1):
        base = " ".join(out.split()[-n:])
        if base in KIND and set(out.split()[:-n]) <= KIND[base]:
            return base
    first = out.split()
    if len(first) > 1 and first[0] in KIND and set(first[1:]) <= KIND[first[0]]:
        return first[0]                                                    # celery stalk
    cut = re.search(r"\b(chicken (?:breast|thigh|leg|drumstick|wing|tender)|ground (?:beef|pork|turkey|chicken|lamb))\b", out)
    if cut and not re.search(r"sausage|soup|seasoning|broth|base", out):
        return cut[1]
    return SYN2.get(out, ing.SYN.get(out, out))


SYN2 = {"whole-wheat bread": "bread"}


def needs(c):
    """What on the shelf satisfies a recipe asking for c."""
    out = [c]
    if c in PARENT:
        out.append("any " + PARENT[c])
    if c == "salt and pepper":
        out.append("salt")
    return out


def gives(c):
    """What having c on the shelf satisfies."""
    out = [c]
    if c in FAMILY:
        out.append("any " + c)
    if c in PARENT and PARENT[c] not in ONE_WAY:
        out.append(PARENT[c])
    return out


# ---------- what's on the shelf ----------
def day(s):
    if not s:
        return None
    try:
        return dt.date.fromisoformat(str(s)).isoformat()
    except ValueError:
        raise ValueError("That isn't a valid date.") from None


def items():
    got = db.rows("SELECT * FROM pantry")
    got.sort(key=lambda i: (ing.AISLE_ORDER.index(i["aisle"]) if i["aisle"] in ing.AISLE_ORDER else 98, i["name"].lower()))
    return got


def put(c, name, key, amount="", aisle=None, use_by=None):
    old = c.execute("SELECT id FROM pantry WHERE key=?", (key,)).fetchone()
    if old:
        c.execute("UPDATE pantry SET amount=CASE WHEN ?!='' THEN ? ELSE amount END, use_by=coalesce(?,use_by) WHERE id=?", (amount, amount, use_by, old[0]))
        return 0
    c.execute("INSERT INTO pantry(key,name,amount,aisle,use_by) VALUES(?,?,?,?,?)", (key, name[:1].upper() + name[1:200], amount[:80], aisle or ing.aisle(key), use_by))
    return 1


def add(text):
    """'chicken thighs, 2 cans black beans, rice' -- commas or new lines between things."""
    parts = [p.strip() for p in re.split(r"[,;\n]+", str(text or "")[:8000]) if p.strip()]
    if not parts:
        raise ValueError("Type something to add.")
    n = 0
    with db.tx() as c:
        for part in parts[:300]:
            p = ing.parse(part[:200])
            amount = (ing.fmt_amount(p["qty"], p["unit"]) if p["unit"] else ing.fmt_qty(p["qty"])) if p["qty"] else ""
            n += put(c, p["name"], p["key"], amount, ing.aisle(p["key"], p["unit"]))
    return {"added": n, "already": len(parts[:300]) - n}


def change(pid, d):
    row = {}
    if "name" in d:
        row["name"] = str(d["name"]).strip()[:200]
        if not row["name"]:
            raise ValueError("The item needs a name.")
        row["key"] = ing.parse(row["name"])["key"]
        row["aisle"] = ing.aisle(row["key"])
        if db.one("SELECT 1 FROM pantry WHERE key=? AND id!=?", row["key"], pid):
            raise ValueError("That's already in your pantry.")
    if "amount" in d:
        row["amount"] = str(d["amount"] or "").strip()[:80]
    if "use_by" in d:
        row["use_by"] = day(d["use_by"])
    if row:
        with db.tx() as c:
            if not c.execute("UPDATE pantry SET " + ",".join(f"{k}=?" for k in row) + " WHERE id=?", [*row.values(), pid]).rowcount:
                raise KeyError


def stock(lid):
    """Put everything ticked off on a shopping list into the pantry."""
    with db.tx() as c:
        if not c.execute("SELECT 1 FROM lists WHERE id=?", (lid,)).fetchone():
            raise KeyError
        got = c.execute("SELECT name,key,amount,aisle FROM list_items WHERE list_id=? AND checked=1 AND have=0", (lid,)).fetchall()
        if not got:
            raise ValueError("Tick off what you bought first.")
        n = sum(put(c, i["name"], i["key"] or ing.key(i["name"]), i["amount"], i["aisle"]) for i in got)
    return {"added": n, "already": len(got) - n}


def shelf():
    """{what it satisfies: pantry item, or None for something always in the kitchen}"""
    out = {}
    for s in db.setting("staples"):
        for g in gives(canon(ing.key(s))):
            out[g] = None
    for i in items():
        for g in gives(canon(i["key"])):
            if out.get(g, i) is not None:
                out.setdefault(g, i)
    return out


def on_shelf(key, have):
    """The pantry covers this shopping list item."""
    return any(n in have for n in needs(canon(key)))


COMMON = """Eggs, Milk, Butter, Cheddar cheese, Parmesan cheese, Yogurt, Sour cream, Cream cheese, Onions, Garlic, Potatoes, Carrots, Celery, Tomatoes, Lemons,
Chicken breasts, Ground beef, Bacon, Rice, Pasta, Spaghetti, Bread, Breadcrumbs, Flour, Sugar, Brown sugar, Icing sugar, Baking powder, Baking soda, Yeast, Vanilla, Cornstarch,
Cocoa powder, Chocolate chips, Honey, Maple syrup, Olive oil, Vegetable oil, Vinegar, Soy sauce, Ketchup, Dijon mustard, Mayonnaise, Worcestershire sauce, Hot sauce, Peanut butter,
Chicken broth, Beef broth, Canned diced tomatoes, Tomato paste, Tomato sauce, Black beans, Chickpeas, Canned tuna, Frozen peas, Frozen corn, Cinnamon, Cumin, Paprika, Chili powder,
Garlic powder, Onion powder, Oregano, Basil, Thyme, Red pepper flakes, Bay leaves"""


def common():
    """Everyday things not in the pantry yet, to tap in instead of typing."""
    have = {canon(i["key"]) for i in items()}
    return [n for n in (x.strip() for x in COMMON.split(",")) if canon(ing.parse(n)["key"]) not in have]


# ---------- what can be made ----------
_cache, _lock = {}, threading.Lock()
# "rice or wine vinegar" is two vinegars, not rice
SHARED = set("vinegar oil broth stock flour sugar sauce juice wine milk cream cheese bean pepper onion seed powder chocolate squash lettuce noodle".split())
WATER = re.compile(r"(?:(?:ice|iced|cold|hot|warm|boiling|lukewarm|cool|tap) )*(?:water|ice cube|ice)s?$")


def read(text):
    """Recipe ingredients as [(name to show, everything that would satisfy it, optional)]."""
    out = {}
    for kind, line in json.loads(text):
        if kind != "i":
            continue
        p = ing.parse(line)
        if WATER.match(p["key"]) or NOT_FOOD.match(p["key"]) or not re.search(r"[a-z]{2}", p["key"]):
            continue
        keys = [p["key"]]
        if " or " in p["name"].lower():                                    # 'butter or margarine': either will do
            parts = [ing.key(x) for x in re.split(r"\s+or\s+", p["name"].lower()) if len(x) > 2]
            keys += [k for k in parts if " " in k or not parts[-1].count(" ") or parts[-1].split()[-1] not in SHARED]
        if p["key"] in ("chicken", "roasting chicken") and not p["unit"] and (p["qty"] == 1 or re.search(r"pound|lb", p["size"])):
            keys = ["whole chicken"]
        want = tuple(dict.fromkeys(n for k in keys for n in needs(canon(k))))
        optional = bool(OPTIONAL.search(line))
        if re.search(r"\brecipes?\b", p["name"], re.I):                     # "1 recipe pizza dough"
            p["name"] = (re.sub(r"\brecipes?\b(?: for)?\s*", "", p["name"], flags=re.I).strip() or p["raw"]) + " (make it)"
        if want[0] not in out or out[want[0]][2] and not optional:
            out[want[0]] = (p["name"], want, optional)
    return list(out.values())


def known():
    """Every usable recipe with its ingredients read. Reading all of them takes a couple of seconds, so it's kept."""
    rows = db.conn().execute("SELECT id,ingredients FROM recipes WHERE hidden=0 AND review=0").fetchall()
    with _lock:
        for rid, text in rows:
            if rid not in _cache or _cache[rid][0] != text:
                _cache[rid] = (text, read(text))
        return {rid: _cache[rid][1] for rid, _ in rows}


def rank(use=()):
    """[(recipe id, have, missing, soon)] for every recipe that uses something in the pantry, easiest first.

    Missing the meat or fish counts double: the dish is hardly "nearly there" without it."""
    have = shelf()
    if not any(have.values()):
        return []
    use = {int(u) for u in use}
    soon = (dt.date.today() + dt.timedelta(5)).isoformat()
    out = []
    for rid, wants in known().items():
        got, missing, used, real, hard = [], [], {}, 0, 0
        for name, want, optional in wants:
            hit = next((n for n in want if n in have), None)
            if hit is None:
                if not optional:
                    missing.append(name)
                    real += 1
                    hard = hard or ing.aisle(want[0]) == "Meat & Seafood"
                continue
            item = have[hit]
            if item:
                real += 1
                used[item["id"]] = item
                got.append({"name": name, "from": item["name"]})
        if not used or real < 2 or not use <= set(used):
            continue
        out.append((rid, got, missing, [i["name"] for i in used.values() if i["use_by"] and i["use_by"] <= soon], len(missing) + bool(hard)))
    out.sort(key=lambda r: (r[4], -len(r[3]), -len(r[1]), r[0] * 7919 % 10007))
    return out


def ideas(category="", missing=None, maxtime=None, favorite=False, use=(), page=1, size=24):
    from . import recipes
    cols = "id,title,book_id,source,source_name,category,tags,image,favorite,rating,total,servings,review"
    where, args = ["hidden=0", "NOT EXISTS(SELECT 1 FROM json_each(tags) WHERE value='Cannabis')"], []
    if category:
        where.append("category=?")
        args.append(category)
    if favorite:
        where.append("favorite=1")
    if maxtime:
        where.append("total IS NOT NULL AND total<=?")
        args.append(int(maxtime))
    ok = {r["id"]: r for r in db.rows(f"SELECT {cols} FROM recipes WHERE {' AND '.join(where)}", *args)}
    got = [r for r in rank(use) if r[0] in ok]
    ready = sum(not r[2] for r in got)
    if missing not in (None, ""):
        got = [r for r in got if len(r[2]) <= int(missing)]
    page = max(1, int(page))
    return {"total": len(got), "ready": ready, "page": page, "pages": max(1, -(-len(got) // size)),
            "recipes": [{**recipes.shape(ok[rid]), "have": h, "missing": m, "soon": s} for rid, h, m, s, _ in got[(page - 1) * size:page * size]]}
