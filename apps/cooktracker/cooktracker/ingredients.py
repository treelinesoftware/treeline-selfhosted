"""Read ingredient lines: amount, unit, the thing to buy, and which aisle it lives in."""
import math
import re

FRACTIONS = {"¼": "1/4", "½": "1/2", "¾": "3/4", "⅐": "1/7", "⅑": "1/9", "⅒": "1/10", "⅓": "1/3", "⅔": "2/3",
             "⅕": "1/5", "⅖": "2/5", "⅗": "3/5", "⅘": "4/5", "⅙": "1/6", "⅚": "5/6", "⅛": "1/8", "⅜": "3/8",
             "⅝": "5/8", "⅞": "7/8"}
SUPER = str.maketrans("¹²³⁴⁵⁶⁷⁸⁹⁰", "1234567890")
LIGATURES = {"ﬁ": "fi", "ﬂ": "fl", "ﬀ": "ff", "ﬃ": "ffi", "ﬄ": "ffl", "­": "", "​": "", "﻿": "",
             " ": " ", " ": " ", " ": " ", " ": " ", " ": " ", "−": "-", "‑": "-"}


def clean(text):
    """Normalise ligatures, odd spaces and every style of fraction to plain '1 1/2'."""
    for a, b in LIGATURES.items():
        text = text.replace(a, b)
    text = re.sub(r"[⁄∕]", "/", text)
    text = re.sub(r"(f[il]) (?!oz|ounce|and |or )(?=[a-z]{2})", r"\1", text)   # 'fl our' -> 'flour'
    for a, b in FRACTIONS.items():
        if a in text:
            text = re.sub(r"(\d)?\s?" + a, lambda m: (m.group(1) + " " if m.group(1) else "") + b, text)
    text = re.sub(r"[¹²³⁴⁵⁶⁷⁸⁹⁰]+(?=\s?/)|(?<=/)\s?[¹²³⁴⁵⁶⁷⁸⁹⁰]+", lambda m: m[0].translate(SUPER), text)
    text = re.sub(r"(\d)\s*/\s*(\d)", r"\1/\2", text)
    text = re.sub(r"([a-z,])(\d{1,2}/\d)", r"\1 \2", text)                  # 'into1/4-inch'
    text = re.sub(r"(?<![\w.])(\d+)([A-Za-z][a-z]{2,})", r"\1 \2", text)   # '8eggs'
    # "11/2 cups" is a one-and-a-half whose superscript was lost
    text = re.sub(r"(?<![\d/.])(\d)([1357])/([2348])(?![\d/])",
                  lambda m: f"{m[1]} {m[2]}/{m[3]}" if int(m[2]) < int(m[3]) else m[0], text)
    return re.sub(r"\s+", " ", text).strip()


NUM = r"(?:\d+ \d+/\d+|\d+/\d+|\d*\.\d+|\d+(?:,\d{3})*)"
WORDNUM = {"a": 1, "an": 1, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7,
           "eight": 8, "nine": 9, "ten": 10, "twelve": 12, "half": .5}
UNITS = {
    "tsp": "tsp tsps tsp. teaspoon teaspoons teaspoonful teaspoonfuls",
    "tbsp": "tbsp tbsps tbs tbl tblsp tablespoon tablespoons tablespoonful tablespoonfuls",
    "cup": "cup cups c cupful cupfuls",
    "fl oz": "floz", "pint": "pint pints pt pts", "quart": "quart quarts qt qts", "gallon": "gallon gallons gal",
    "ml": "ml mls millilitre millilitres milliliter milliliters", "l": "l litre litres liter liters",
    "cl": "cl", "dl": "dl",
    "oz": "oz ounce ounces ozs", "lb": "lb lbs pound pounds", "g": "g gr gram grams gm gms",
    "kg": "kg kgs kilo kilos kilogram kilograms",
    "can": "can cans tin tins", "jar": "jar jars", "package": "package packages pkg pkgs packet packets pack packs pkt",
    "box": "box boxes", "bag": "bag bags", "bottle": "bottle bottles", "carton": "carton cartons", "tub": "tub tubs",
    "envelope": "envelope envelopes", "container": "container containers",
    "clove": "clove cloves", "head": "head heads", "bunch": "bunch bunches", "stalk": "stalk stalks rib ribs",
    "sprig": "sprig sprigs", "slice": "slice slices", "stick": "stick sticks", "piece": "piece pieces",
    "sheet": "sheet sheets", "loaf": "loaf loaves", "ear": "ear ears", "scoop": "scoop scoops",
    "pinch": "pinch pinches", "dash": "dash dashes", "handful": "handful handfuls", "drop": "drop drops",
    "splash": "splash splashes", "ring": "ring rings", "tube": "tube tubes", "brick": "brick bricks", "knob": "knob knobs", "drizzle": "drizzle",
}
UNIT = {w: u for u, ws in UNITS.items() for w in ws.split()}
# base amounts for adding things up
VOLUME = {"tsp": 4.92892, "tbsp": 14.7868, "cup": 236.588, "fl oz": 29.5735, "pint": 473.176, "quart": 946.353,
          "gallon": 3785.41, "ml": 1, "cl": 10, "dl": 100, "l": 1000}
WEIGHT = {"oz": 28.3495, "lb": 453.592, "g": 1, "kg": 1000}
TRACE = {"pinch", "dash", "drop", "splash", "drizzle"}

BULLET = re.compile(r"^[\s•●○◦▪■□♦◆*·‣➢✓❏☐–—-]+(?=\S)")
QTY = re.compile(rf"^(?:about |approximately |approx\.? |scant |heaping |heaped |generous |up to )?({NUM})"
                 rf"(?:\s*(?:-|–|—|to|or)\s*({NUM}))?(?!\d)\s*-?\s*", re.I)
VERBS = set("""hold half lift scoop brush leave bring wrap mound keep get pull knock cube store roll gather both each one add adjust allow arrange assemble bake baste beat blend boil break bring brown brush carefully check chill
chop close coat combine continue cook cool core cover cream crush cut decorate dip discard dissolve divide drain drizzle
drop dust fill finish flip fold form fry garnish gently grate grease grill heat if immediately in insert invert knead
ladle lay let lightly line lock loosen lower make mash measure meanwhile melt mix once open pat peel pierce pipe place
position pour preheat prepare press process puree push put reduce refrigerate release remove repeat reserve rest return
rinse roast roll rub run saute sauté scatter scrape seal sear season select serve set shake shape sift simmer sit slice
slide slowly soak spoon spray spread sprinkle stir store strain stretch swirl take taste tear test the then this thread
tie tip to top toss transfer trim turn unmold unroll use using warm wash when whip whisk while wipe with work wrap you your
""".split())
NOT_ING = re.compile(r"^[\d.]+\s*(?:°|degrees|minutes?|mins?\b|hours?|hrs?\b|servings?|portions?|calories|kcal|cal\b|people|"
                     r"(?:grams?|g) (?:of |total |sat\w* |trans )?(?:fat|protein|carb|fib|sugars?\b(?=[;,. ]*$|[;,] ))|mg\b|%|"
                     r"percent|x \d+\s*(?:-?inch|cm|in\b)|inch|in\.|cm\b|mm\b|days?|weeks?|months?|years?|am\b|pm\b)", re.I)
WEAK = re.compile(r"^(?:kosher |sea |table |fine |coarse |flaky |pinch |a pinch|salt|freshly ground|ground |black pepper|"
                  r"pepper|juice |zest |grated zest|finely grated|a (?:few|handful|little|splash|dash|drizzle|knob)|handful|"
                  r"few |dash |cooking spray|nonstick|non-stick|vegetable oil|olive oil|extra[- ]virgin|canola|oil |butter|"
                  r"flour|chopped |fresh |sliced |shredded |minced |whipped |powdered|confectioners|icing sugar|parsley|"
                  r"cilantro|lemon|lime|water|ice|toasted |garnish|optional|crushed |cooked |hot |warm |softened)", re.I)


def number(s):
    s = s.replace(",", "").strip().lower()
    if s in WORDNUM:
        return WORDNUM[s]
    total = 0.0
    for part in s.split():
        if "/" in part:
            a, b = part.split("/")
            if not float(b):
                return None
            total += float(a) / float(b)
        else:
            total += float(part)
    return total


def strip_bullet(s):
    return BULLET.sub("", s).strip()


def looks_strong(line):
    """A line that can hardly be anything other than an ingredient ('2 cups flour')."""
    s = strip_bullet(line)
    if not 4 <= len(s) <= 220:
        return False
    m = QTY.match(s)
    if not m or NOT_ING.match(s[m.start(1):]):
        return False
    rest = s[m.end():].strip()
    if re.match(r"\d+(?:[./]\d+)?\s*-?\s*(?:ounce|oz|pound|lb|inch|g|gram|ml)\b", rest) and len(s) < 130:
        return True                                                       # 6 6-ounce fish fillets
    if not rest or not re.match(r"[A-Za-z(“\"'éè]", rest):
        return False
    if rest[0] == "(":
        return len(s) < 160
    w = re.match(r"[A-Za-zéèñ'-]+\.?", rest)
    word = w.group(0).lower().rstrip(".") if w else ""
    if word in UNIT:
        return len(rest) > len(word) + 1 and len(s) < 220
    if rest[0].isupper() and len(s) > 60 or word in VERBS or re.match(r"\d+\s*[.)]\s", s):
        return False
    return len(s) < 130 and not (s.endswith(".") and len(s.split()) > 12)


def looks_weak(line):
    s = strip_bullet(line)
    return 2 < len(s) < 110 and bool(WEAK.match(s)) and not (s.endswith(".") and len(s.split()) > 8)


PREP = set("""chopped minced diced sliced grated shredded crushed peeled seeded cored trimmed halved quartered cubed
julienned torn crumbled melted softened beaten sifted packed firmly lightly finely coarsely roughly thinly thickly
freshly cooked uncooked rinsed drained thawed toasted divided plus more optional large medium small extra-large jumbo
medium-size medium-sized good-quality quality ripe heaping scant level generous about approximately pitted deveined
boiling cold warm hot lukewarm chilled room-temperature homemade store-bought prepared fresh whole-leaf big
thick thin bite-size slightly very well cut into for mashed washed cleaned dried-out scrubbed hulled stemmed
separated deseeded de-seeded podded zested juiced few of the some your favorite favourite""".split())
HERB = re.compile(r"\b(?:basil|thyme|rosemary|sage|oregano|dill|tarragon|marjoram|mint|bay lea)", re.I)
CONTAINERS = {"can", "jar", "package", "box", "bag", "bottle", "carton", "tub", "container", "tube", "brick", "envelope", "bunch", "head", "loaf", "ear"}
KEEP_FIRST = {"cold cuts", "hot sauce", "hot dog", "hot dogs", "hot pepper", "hot fudge", "cold brew"}
SYN = {"all purpose flour": "all-purpose flour", "plain flour": "all-purpose flour", "ap flour": "all-purpose flour",
       "flour": "all-purpose flour", "unbleached flour": "all-purpose flour",
       "unbleached all-purpose flour": "all-purpose flour", "white sugar": "sugar", "granulated sugar": "sugar",
       "caster sugar": "sugar", "superfine sugar": "sugar", "light brown sugar": "brown sugar",
       "dark brown sugar": "brown sugar", "confectioners' sugar": "icing sugar", "confectioners sugar": "icing sugar",
       "powdered sugar": "icing sugar", "confectioner's sugar": "icing sugar", "kosher salt": "salt",
       "sea salt": "salt", "table salt": "salt", "fine sea salt": "salt", "coarse salt": "salt",
       "fine salt": "salt", "ground black pepper": "black pepper", "ground pepper": "black pepper",
       "pepper": "black pepper", "black peppercorn": "black pepper", "scallion": "green onion",
       "spring onion": "green onion", "extra-virgin olive oil": "olive oil", "extra virgin olive oil": "olive oil",
       "evoo": "olive oil", "garlic clove": "garlic", "clove garlic": "garlic", "unsalted butter": "butter",
       "salted butter": "butter", "vanilla": "vanilla extract", "pure vanilla extract": "vanilla extract",
       "cilantro leaf": "cilantro", "parsley leaf": "parsley", "flat-leaf parsley": "parsley",
       "italian parsley": "parsley", "coriander leaf": "cilantro", "bicarbonate of soda": "baking soda",
       "corn starch": "cornstarch", "cornflour": "cornstarch", "egg yolk": "egg", "egg white": "egg",
       "lemon juice": "lemon juice", "parmesan": "parmesan cheese", "cheddar": "cheddar cheese",
       "heavy whipping cream": "heavy cream", "whipping cream": "heavy cream", "double cream": "heavy cream",
       "boneless skinless chicken breast": "chicken breast", "skinless boneless chicken breast": "chicken breast", "chicken breast fillet": "chicken breast",
       "skinless boneless chicken-breast half": "chicken breast", "chicken breast half": "chicken breast",
       "skinless, boneless chicken breast": "chicken breast", "yellow onion": "onion", "white onion": "onion"}


def singular(word):
    w = word
    if len(w) < 4 or w.endswith(("ss", "us", "is")) or w in {"molasses", "hummus", "couscous", "oats", "greens", "swiss",
                                                              "grits", "capers", "asparagus", "brussels", "schnapps"}:
        return w
    if w.endswith("ies"):
        return w if w in {"cookies", "brownies", "smoothies"} and False else (w[:-3] + "y" if w not in {"cookies", "brownies"} else w[:-1])
    if w.endswith("halves"):
        return w[:-3] + "f"
    if w.endswith("leaves"):
        return w[:-6] + "leaf"
    if w.endswith("loaves"):
        return w[:-6] + "loaf"
    if w.endswith("oes"):
        return w[:-2]
    if w.endswith(("ches", "shes", "xes", "sses")):
        return w[:-2]
    return w[:-1] if w.endswith("s") else w


def parse(line):
    """'1 (14-ounce) can diced tomatoes, drained' -> qty 1, unit can, size 14-ounce, name diced tomatoes."""
    raw = strip_bullet(clean(line))
    s = raw
    qty = None
    unit = ""
    size = ""
    m = QTY.match(s)
    if m:
        qty = number(m.group(2) or m.group(1))
        s = s[m.end():]
    else:
        m = re.match(r"(a|an|one|two|three|four|five|six|seven|eight|nine|ten|twelve|half)\b(?: an?)?\s+", s, re.I)
        if m:
            qty = number(m.group(1))
            s = s[m.end():]
    m = re.match(rf"x\s*({NUM}\s*-?\s*[A-Za-z]+)\b\.?\s*", s)          # 2 x 200g chicken breasts
    if m and qty:
        size, s = m.group(1), s[m.end():]
    m = re.match(r"\(([^)]*)\)\s*", s)                                   # (14-ounce)
    if m:
        size = size or m.group(1)
        s = s[m.end():]
    m = re.match(rf"({NUM}(?:\s*(?:to|-|–)\s*{NUM})?\s*-?\s*(?:ounces?|oz|pounds?|lbs?|g|grams?|kg|ml|inch|quart|cm)\b\.?)-?\s*", s, re.I)
    if m and qty:                                                         # 1 14-ounce can
        size, s = size or m.group(1), s[m.end():]
    s = re.sub(r"^(?:small|medium|large|heaping|heaped|level|scant|generous|rounded|big|good)\s+(?=\w+)",
               lambda mm: "" if re.match(r"\S+\s+([A-Za-z]+)", s) and
               (re.match(r"\S+\s+([A-Za-z]+)", s).group(1).lower() in UNIT) else mm.group(0), s, flags=re.I)
    m = re.match(r"(fl\.?\s*oz|fluid ounces?|[A-Za-z]+)\b\.?\s*", s)
    if m:
        w = m.group(1).lower()
        if w.startswith("fl") and "o" in w and w not in ("flour", "flounder"):
            unit = "fl oz"
            s = s[m.end():]
        elif w in UNIT and (qty is not None or UNIT[w] in ("pinch", "dash", "handful", "splash", "drizzle", "knob")):
            if m.group(1) == "T":
                unit = "tbsp"
            else:
                unit = UNIT[w]
            s = s[m.end():]
            qty = 1 if qty is None else qty
    s = re.sub(r"^/\s*[\d./ ]+\s*[A-Za-z]+\s+", "", s)                   # 175g/6oz butter
    m = re.match(r"\(([^)]*)\)\s*", s)
    if m:
        size = size or m.group(1)
        s = s[m.end():]
    extra = re.match(rf"(?:plus|\+|and)\s+({NUM})\s*([A-Za-z]+)\.?\s+", s)  # 1 cup plus 2 tablespoons sugar
    if extra and unit:
        u2 = UNIT.get(extra.group(2).lower())
        table = VOLUME if unit in VOLUME else WEIGHT if unit in WEIGHT else {}
        if u2 in table:
            qty += number(extra.group(1)) * table[u2] / table[unit]
            s = s[extra.end():]
    s = re.sub(r"^(?:of|each|round slices)\s+", "", s, flags=re.I)
    s = re.sub(r"^-?\s*inch(?:-long)?\s+(?:piece|knob|length|stick|chunk)s?\s+(?:of\s+)?", "", s, flags=re.I)
    s = re.sub(r"^(?:fresh(?:ly)? or )(?:thawed )?frozen\s+", "", s, flags=re.I)
    s = re.sub(rf"^to\s+{NUM}\s+[a-z]+\s+", "", s, flags=re.I)
    s = re.sub(rf"^(?:(?:small|medium|large)\s+)?or\s+(?:{NUM}\s+)?(?:(?:small|large|medium)(?:er)?\s+)?(?:(?:{'|'.join(w for w in UNIT if len(w) > 2)})\s+)?", "", s, flags=re.I)
    m = re.match(r"dozen\s+", s, re.I)
    if m and qty:
        qty, s = qty * 12, s[m.end():]
    s = re.sub(r"^(?:strips?|slices?|links?|packets?)\s+(?:of\s+)?(?=[a-z])", "", s, flags=re.I)
    name = s
    note = ""
    name = re.sub(r"\([^)]*\)?", " ", name)
    cut = re.search(r"\s*(?:[,;:]|\s[–—-]\s|\bplus\b|\bdivided\b|\bfor (?:the |serving|garnish|dusting|greasing|brushing)|\bto taste\b|"
                    r"\bas needed\b|\bsuch as\b|\bpreferably\b|\boptional\b|\bcut (?:into|in)\b|\bat room\b|\bor more\b|\.\s)", name)
    if cut and cut.start() > 2:
        head = name[:cut.start()]
        # "skinless, boneless chicken breasts": the food comes after the comma
        if name[cut.start():].lstrip().startswith(",") and all(w.lower() in PREP or w.lower() in {"skinless", "boneless", "bone-in", "skin-on"} for w in head.split()):
            head = name.replace(",", " ", 1)
            cut2 = re.search(r"\s*[,;]", head)
            head = head[:cut2.start()] if cut2 else head
        note = name[len(head):].strip(" ,;:-–—.")
        name = head
    name = re.sub(r"\s+", " ", name).strip(" .,*-–—'\"")
    m = re.match(r"(?:the )?(?:finely )?(?:grated |fresh )?(?:juice|zest|peel)(?: and (?:juice|zest))? (?:of|from) (?:(\S+(?: \d/\d)?) )?(?:an? )?(.+)", name, re.I)
    if m:                                                                 # juice of 1 lemon -> lemon
        q = None
        try:
            q = number(m.group(1)) if m.group(1) else None
        except ValueError:
            m = None
        if m:
            qty, unit, name = q or qty or 1, "", m.group(2)
    m = re.match(rf"{NUM}\s+([A-Za-z]+)\s+(?=[a-z])", name)
    if m and m.group(0).split()[-1].lower() in UNIT:
        name = name[m.end():]
    words = name.split()
    if " ".join(words[:2]).lower() not in KEEP_FIRST and unit not in ("can", "jar"):
        fresh = any(w.lower() in ("fresh", "freshly") for w in words) and HERB.search(name)
        while len(words) > 1 and words[0].lower().strip(",") in PREP:
            words.pop(0)
        if fresh:
            words.insert(0, "fresh")
    while len(words) > 1 and words[-1].lower() in PREP:
        words.pop()
    if len(words) > 1 and words[0].lower() in ("and", "or"):
        words.pop(0)
    name = " ".join(words).strip(" ,.*") or raw
    k = key(name)
    if unit in ("can", "jar") and len(words) > 1 and "tomato" in k:
        k = " ".join([w.lower() for w in words[:-1]] + [singular(words[-1].lower())])
    if k == "garlic" and not unit and qty:
        unit = "clove"
    return {"raw": raw, "qty": round(qty, 6) if qty is not None else None, "unit": unit, "size": size, "name": name, "note": note, "key": k}


def key(name):
    k = name.lower().replace("’", "'").replace("ñ", "n")
    if " or " in k:                                # 'canola or vegetable oil' -> 'canola oil'
        a, b = k.split(" or ", 1)
        k = f"{a} {re.split(r'[,(]', b)[0].split()[-1]}" if len(a.split()) == 1 and len(b.split()) > 1 else a
    k = re.sub(r"[^a-z0-9éèñçâêîûôäöü'&%, -]", " ", k)
    words = [w for w in k.replace(",", " ").split() if w not in PREP or w == "fresh" and HERB.search(k)]
    if not words:
        words = k.split() or ["item"]
    words[-1] = singular(words[-1])
    if len(words) > 1 and words[-1] in ("leaf", "leave", "sprig") and (HERB.search(k) or re.search("cilantro|parsley", k)) and "bay" not in words:
        words.pop()
    k = " ".join(words)
    if k.endswith(" clove"):
        k = k[:-6] if "garlic" in k else k
    return SYN.get(k, k)


AISLES = [
    ("Produce", """fresh basil|fresh thyme|fresh rosemary|parsley|cilantro|dill|mint|chive|lettuce|spinach|kale|arugula|rocket|cabbage|
     onion|shallot|leek|garlic|potato|carrot|celery|bell pepper|jalape|serrano|poblano|red pepper$|green pepper|yellow pepper|chile pepper|
     tomato|cucumber|zucchini|courgette|squash|pumpkin$|eggplant|aubergine|broccoli|cauliflower|mushroom|asparagus|green bean|snap pea|
     snow pea|corn on|ear corn|avocado|lemon|lime|orange$|apple$|banana|berry|grape$|grapefruit|melon|mango|pineapple|peach|pear$|plum|cherry$|
     fennel|radish|beet|turnip|parsnip|ginger$|ginger root|lemongrass|bok choy|sprout|herb|salad|endive|chard|collard|fig$|kiwi|artichoke|okra|orange zest|rhubarb|pomegranate|tofu|romaine|chile$|chili$|chilli$|galangal|jicama|pepper$|sprig|wrapper|watercress|escarole|papaya|nectarine|tomatillo|bean curd|rutabaga|gingerroot|tangelo|clementine|orange rind"""),
    ("Meat & Seafood", """chicken|beef|pork|turkey|lamb|veal|duck|bacon|ham$|sausage|steak|ground round|chorizo|prosciutto|pancetta|salami|pepperoni|
     salmon|tuna|cod|tilapia|halibut|shrimp|prawn|scallop|crab|lobster|clam|mussel|fish|anchov|roast|brisket|rib$|hot dog|meatball|venison|bratwurst|squid|trout|kielbasa|mortadella|quail|\\bbass\\b|\\bham\\b|snapper|swordfish|mahi"""),
    ("Dairy & Eggs", """milk|butter$|cream$|cream cheese|cheese|yogurt|yoghurt|egg$|half-and-half|half and half|buttermilk|sour cream|margarine|mozzarella|
     parmesan|cheddar|ricotta|feta|mascarpone|gruy|parmigiano|pecorino|provolone|creme fraiche|crème fraîche|ghee|custard|whipped topping"""),
    ("Frozen", "frozen|ice cream|puff pastry|phyllo|filo|sorbet|tater tot|^ice$"),
    ("Bakery", "bread$|bun$|roll$|bagel|tortilla|pita|baguette|ciabatta|naan|croissant|loaf|brioche|english muffin|sourdough|focaccia|foccacia|challah|biscuits"),
    ("Baking", """flour|sugar|baking|yeast|vanilla|cocoa|chocolate|cornstarch|corn syrup|molasses|honey|maple syrup|sprinkle|food colo|gelatin|
     marzipan|fondant|cake mix|pudding mix|marshmallow|shortening|almond extract|extract$|condensed milk|evaporated milk|oat|cornmeal|
     candy|candies|pie crust|graham|cream of tartar|coconut|syrup|frosting|buttermilk powder|bran|wheat germ|powdered milk"""),
    ("Spices", """\\bsalt\\b|black pepper|white pepper|cinnamon|nutmeg|cumin|paprika|oregano|basil|thyme|rosemary|sage|chili powder|chilli powder|curry powder|
     turmeric|coriander|cardamom|clove|allspice|bay leaf|cayenne|pepper flake|seasoning|garlic powder|onion powder|ground ginger|saffron|
     fennel seed|mustard seed|sesame seed|poppy seed|caraway|mace|five-spice|five spice|garam masala|tarragon|marjoram|vanilla bean|spice|peppercorn|msg"""),
    ("Nuts & Snacks", "almond|walnut|pecan|cashew|peanut$|pistachio|hazelnut|pine nut|nut$|raisin|dried cranberr|currant|sultana|date$|apricot|chip|pretzel|cracker|popcorn|seed|prune|cookie|wafer"),
    ("Canned & Jarred", """bean$|chickpea|lentil|broth|stock$|bouillon|tomato paste|tomato sauce|tomato puree|canned|coconut milk|olive\\b|caper|pickle|salsa|
     pasta sauce|marinara|peanut butter|jam$|jelly|preserve|soup|applesauce|enchilada|pesto|corn$|hominy|water chestnut|bamboo|pea$|pimiento|pie filling|crushed tomato"""),
    ("Pasta, Rice & Grains", "pasta|spaghetti|noodle|macaroni|penne|lasagn|rice|quinoa|couscous|barley|bulgur|farro|orzo|linguine|fettuc|rigatoni|ziti|polenta|grits|tortellini|ravioli|cereal|granola|ramen|breadcrumb|bread crumb|panko|millet|fusilli|stuffing"),
    ("Oils, Sauces & Condiments", "oil$|vinegar|soy sauce|sauce|ketchup|mustard|mayonnaise|mayo|dressing|tahini|sriracha|chili paste|curry paste|chipotle|adobo|tabasco|horseradish|miso|mirin|tamari|hoisin|cooking spray|relish|hummus|harissa"),
    ("Drinks", "wine|beer|brandy|rum$|vodka|whisk|bourbon|liqueur|juice|coffee|espresso|tea$|soda|cola|sherry|champagne|cider|kahl|tequila|sake|seltzer|stout|vermouth|cognac"),
]
PRIORITY = [(re.compile(r"^(?:(?:salt and|cayenne|lemon|s[iz]e?chuan|black|white|ground|coarse) )*pepper$|^ground (?!beef|pork|lamb|turkey|chicken|veal|round|chuck|venison|sausage|meat|almond|coffee|flax)|seasoning|star anise|lemon-pepper"), "Spices"),
            (re.compile(r"dried .*(?:bean|lentil|pea)$|^(?:red |green |brown )?lentil"), "Pasta, Rice & Grains"),
            (re.compile(r"^canned|^jarred|pickled|marinated|pepperoncini|fire-roasted"), "Canned & Jarred"),
            (re.compile(r"horseradish|molasses|chili-garlic|pepper paste"), "Oils, Sauces & Condiments"),
            (re.compile(r"pie crust|hash brown"), "Frozen"),
            (re.compile(r"dried (?:cherr|cranb|fruit|apricot|fig|currant|blueb|mango|apple|plum|date)"), "Nuts & Snacks"),
            (re.compile(r"dressing|vinaigrette"), "Oils, Sauces & Condiments"),
            (re.compile(r"^fresh (?!mozz|goat|ricotta|pasta|bread|salmon|tuna|cod)"), "Produce"),
            (re.compile(r"pretzel|doritos|tortilla chip|potato chip|corn chip|granola bar"), "Nuts & Snacks"),
            (re.compile(r"garlic powder|onion powder|red pepper flake|chili powder|cumin|dried |ground (?:ginger|coriander|cinnamon|clove|nutmeg|black|white|cardamom|allspice|mustard)|lemon pepper|garlic salt|celery salt|celery seed"), "Spices"),
            (re.compile(r"^frozen "), "Frozen"),
            (re.compile(r"tomato (?:paste|sauce|puree)|(?:diced|crushed|stewed|canned|sun-dried) tomato|broth|stock|bouillon|peanut butter|coconut milk|soup|jam$|chicken base|beef base"), "Canned & Jarred"),
            (re.compile(r"(?:soy|fish|oyster|hot|worcestershire|barbecue|bbq|steak|chili|pepper|teriyaki|pasta|tartar) sauce|vinegar|\boil$|mustard$"), "Oils, Sauces & Condiments"),
            (re.compile(r"bread ?crumb|rice noodle|egg noodle"), "Pasta, Rice & Grains"),
            (re.compile(r"(?:chocolate|butterscotch|peanut butter) chip|baking|buttermilk pancake|pumpkin p|almond flour|rice flour|almond extract|lemon extract|cake mix"), "Baking"),
            (re.compile(r"(?:orange|apple|pineapple|cranberry|grape|tomato) juice|ginger ale|ginger beer|apple cider$"), "Drinks"),
            (re.compile(r"almond milk|soy milk|oat milk|coconut yogurt|butter$"), "Dairy & Eggs"),
            (re.compile(r"black bean|kidney bean|white bean|pinto|cannellini|chickpea|garbanzo"), "Canned & Jarred"),
            (re.compile(r"hamburger bun|hot dog bun|corn tortilla"), "Bakery")]
AISLE_RX = [(n, re.compile("|".join(p.strip() for p in pat.replace("\n", "").split("|")))) for n, pat in AISLES]
AISLE_ORDER = [a for a, _ in AISLES] + ["Other"]


def aisle(k, unit=""):
    if unit == "can" and "frozen" not in k:
        return "Canned & Jarred"
    for rx, name in PRIORITY:
        if rx.search(k):
            return name
    for name, rx in AISLE_RX:
        if rx.search(k):
            return name
    return "Other"


def fmt_qty(q):
    """1.5 -> '1 1/2', rounded to fractions a cook would use."""
    if q is None:
        return ""
    if q >= 10:
        return f"{q:.0f}"
    whole = int(q + 1e-6)
    frac = q - whole
    best = min(((0, ""), (1 / 8, "1/8"), (1 / 4, "1/4"), (1 / 3, "1/3"), (3 / 8, "3/8"), (1 / 2, "1/2"), (5 / 8, "5/8"),
                (2 / 3, "2/3"), (3 / 4, "3/4"), (7 / 8, "7/8"), (1, "+")), key=lambda f: abs(f[0] - frac))
    if best[1] == "+":
        whole, best = whole + 1, (0, "")
    if not whole and not best[1]:
        return f"{q:.2g}"
    return " ".join(x for x in (str(whole) if whole else "", best[1]) if x)


def fmt_amount(qty, unit):
    if qty is None:
        return ""
    u = unit
    if unit in ("g", "ml"):
        return f"{round(qty)} {unit}"
    if unit not in VOLUME and unit not in WEIGHT and unit and qty > 1:
        u = unit + ("es" if unit.endswith(("ch", "sh", "x")) else "s") if unit != "loaf" else "loaves"
    elif unit == "cup" and qty > 1:
        u = "cups"
    return f"{fmt_qty(qty)} {u}".strip()


def combine(amounts):
    """Add up [(qty, unit)]; volumes go together, weights go together, everything else by its own unit."""
    vol, wt, other, metric_v, metric_w = 0.0, 0.0, {}, True, True
    unknown = False
    for qty, unit in amounts:
        if qty is None:
            unknown = True
        elif unit in VOLUME:
            vol += qty * VOLUME[unit]
            metric_v &= unit in ("ml", "cl", "dl", "l")
        elif unit in WEIGHT:
            wt += qty * WEIGHT[unit]
            metric_w &= unit in ("g", "kg")
        elif unit not in TRACE:
            other[unit] = other.get(unit, 0) + qty
        else:
            unknown = True
    out = []
    if wt:
        if metric_w:
            out.append((wt / 1000, "kg") if wt >= 1000 else (wt, "g"))
        else:
            out.append((wt / WEIGHT["lb"], "lb") if wt >= WEIGHT["lb"] * .99 else (wt / WEIGHT["oz"], "oz"))
    if vol:
        if metric_v:
            out.append((vol / 1000, "l") if vol >= 1000 else (vol, "ml"))
        else:
            u = "cup" if vol >= VOLUME["cup"] * .24 else "tbsp" if vol >= VOLUME["tbsp"] * .99 else "tsp"
            out.append((vol / VOLUME[u], u))
    out += [(q, u) for u, q in sorted(other.items(), key=lambda kv: kv[0] != "")]
    return out, unknown


def scale_line(line, factor):
    """Rewrite the leading amount of an ingredient line for a different number of servings."""
    s = strip_bullet(clean(line))
    m = QTY.match(s)
    if not m or abs(factor - 1) < 1e-6:
        return s
    def f(x):
        return fmt_qty(number(x) * factor) if number(x) else x
    new = f(m.group(1)) + (f" to {f(m.group(2))}" if m.group(2) else "")
    tail = s[m.end(2) if m.group(2) else m.end(1):]
    return s[:m.start(1)] + new + tail


def shop_round(q, unit):
    """Nobody buys 1 7/8 tbsp or 2/3 of a can: round up to something sensible."""
    if unit in CONTAINERS or unit == "":
        return whole(q)
    if unit in ("g", "ml"):
        return math.ceil(q / 5 - 1e-6) * 5
    return math.ceil(q * 4 - 1e-4) / 4 if q > 1 else q


def whole(q):
    return max(1, math.ceil(q - .02))
