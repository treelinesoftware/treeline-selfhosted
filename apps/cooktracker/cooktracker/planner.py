"""Menu plans for weeks or months, and the shopping lists made from them."""
import datetime as dt
import json
import random
import re

from . import db, pantry
from . import ingredients as ing

MEALS = ["Breakfast", "Lunch", "Dinner", "Dessert", "Snack"]


def day(s):
    try:
        return dt.date.fromisoformat(str(s))
    except ValueError:
        raise ValueError("That isn't a valid date.") from None


def span(start, end, limit=190):
    a, b = day(start), day(end)
    if b < a:
        raise ValueError("The end date is before the start date.")
    if (b - a).days >= limit:
        raise ValueError("Please choose six months or less at a time.")
    return [a + dt.timedelta(i) for i in range((b - a).days + 1)]


def entries(start, end):
    return [{**e, "image": f"/img/{e['recipe_id']}" if e["image"] and not e["image"].startswith("http") else e["image"]} for e in db.rows(
        """SELECT p.*, r.title, r.image, r.total, r.category, r.servings recipe_servings, r.source_name FROM plan p
           LEFT JOIN recipes r ON r.id=p.recipe_id WHERE p.date BETWEEN ? AND ? ORDER BY p.date, p.position, p.id""", start, end)]


def add(date, meal, recipe_id=None, note="", servings=None, c=None):
    date = day(date).isoformat()
    if meal not in MEALS:
        raise ValueError("Unknown meal.")
    note = str(note or "").strip()[:300]
    if recipe_id:
        if not db.one("SELECT 1 FROM recipes WHERE id=? AND hidden=0", recipe_id):
            raise ValueError("That recipe no longer exists.")
    elif not note:
        raise ValueError("Choose a recipe or type a note.")
    servings = max(1, min(200, int(servings or db.setting("servings"))))
    with db.tx() as c:
        pos = c.execute("SELECT coalesce(max(position),0)+1 FROM plan WHERE date=?", (date,)).fetchone()[0]
        return c.execute("INSERT INTO plan(date,meal,recipe_id,note,servings,position) VALUES(?,?,?,?,?,?)",
                         (date, meal, recipe_id, note, servings, pos)).lastrowid


def change(pid, d):
    row = {}
    if "date" in d:
        row["date"] = day(d["date"]).isoformat()
    if "meal" in d:
        if d["meal"] not in MEALS:
            raise ValueError("Unknown meal.")
        row["meal"] = d["meal"]
    if "servings" in d:
        row["servings"] = max(1, min(200, int(d["servings"])))
    if "note" in d:
        row["note"] = str(d["note"] or "")[:300]
    if row:
        with db.tx() as c:
            if not c.execute("UPDATE plan SET " + ",".join(f"{k}=?" for k in row) + " WHERE id=?", [*row.values(), pid]).rowcount:
                raise KeyError


def clear(start, end, meals=None):
    span(start, end)
    meals = [m for m in (meals or MEALS) if m in MEALS]
    with db.tx() as c:
        return c.execute(f"DELETE FROM plan WHERE date BETWEEN ? AND ? AND meal IN ({','.join('?' * len(meals))})", (start, end, *meals)).rowcount


def copy(start, end, to, times=1):
    """Repeat a stretch of days later on, e.g. this week onto the next three."""
    days = span(start, end)
    times = max(1, min(26, int(times)))
    src = db.rows("SELECT * FROM plan WHERE date BETWEEN ? AND ? ORDER BY date,position", start, end)
    if not src:
        raise ValueError("There is nothing planned on those days to copy.")
    target = day(to)
    last = target + dt.timedelta(len(days) * times - 1)
    if target <= days[-1] and last >= days[0]:
        raise ValueError("The copy would land on the days being copied.")
    n = 0
    with db.tx() as c:
        for t in range(times):
            shift = (target - days[0]).days + t * len(days)
            for e in src:
                d = (day(e["date"]) + dt.timedelta(shift)).isoformat()
                if c.execute("SELECT 1 FROM plan WHERE date=? AND meal=?", (d, e["meal"])).fetchone() and not any(
                        x["date"] == e["date"] and x["meal"] == e["meal"] and x["id"] < e["id"] for x in src):
                    continue                       # don't pile on top of something already planned
                c.execute("INSERT INTO plan(date,meal,recipe_id,note,servings,position) VALUES(?,?,?,?,?,?)",
                          (d, e["meal"], e["recipe_id"], e["note"], e["servings"], e["position"]))
                n += 1
    return n


POOL = {"Breakfast": ["Breakfast"], "Lunch": ["Salad", "Soup", "Main"], "Dinner": ["Main"], "Dessert": ["Dessert"], "Snack": ["Snack"]}


def fill(start, end, meals, source="all", tags=None, maxtime=None, weekend_any=True, gap=14, book=None, rng=random):
    """Fill the empty meals with recipes, mixing up the main ingredient and not repeating within `gap` days."""
    days = span(start, end)
    meals = [m for m in meals if m in MEALS]
    if not meals:
        raise ValueError("Choose at least one meal to fill.")
    lo = (days[0] - dt.timedelta(gap)).isoformat()
    hi = (days[-1] + dt.timedelta(gap)).isoformat()
    near = db.rows("SELECT date, meal, recipe_id FROM plan WHERE date BETWEEN ? AND ?", lo, hi)
    taken = {(e["date"], e["meal"]) for e in near}
    used = {}
    for e in near:
        if e["recipe_id"]:
            used.setdefault(e["recipe_id"], []).append(day(e["date"]))
    pools = {}
    if source == "pantry":
        ready = {r[0]: i for i, r in enumerate(pantry.rank()) if len(r[2]) <= 3}
        if not ready:
            raise ValueError("Add a few more things to your pantry first.")
    for m in meals:
        where, args = ["hidden=0", "review=0", f"category IN ({','.join('?' * len(POOL[m]))})"], list(POOL[m])
        if source == "favorites":
            where.append("favorite=1")
        if book:
            where.append("book_id=?")
            args.append(int(book))
        for t in (tags or [])[:1]:
            where.append("EXISTS(SELECT 1 FROM json_each(tags) WHERE value=?)")
            args.append(t)
        if not tags:
            where.append("NOT EXISTS(SELECT 1 FROM json_each(tags) WHERE value='Cannabis')")
        pools[m] = db.rows(f"SELECT id,total,tags FROM recipes WHERE {' AND '.join(where)}", *args)
        rng.shuffle(pools[m])
        if source == "pantry":
            pools[m] = sorted((r for r in pools[m] if r["id"] in ready), key=lambda r: ready[r["id"]])
    servings = db.setting("servings")
    added, short = 0, 0
    kinds = {"Chicken", "Beef", "Pork", "Seafood", "Turkey", "Lamb", "Pasta"}
    recent = {m: [] for m in meals}
    with db.tx() as c:
        for d in days:
            for m in meals:
                if (d.isoformat(), m) in taken:
                    continue
                limit = int(maxtime) if maxtime and not (weekend_any and d.weekday() >= 5) else None
                ok = [r for r in pools[m] if (not limit or r["total"] and r["total"] <= limit)
                      and all(abs((d - u).days) >= gap for u in used.get(r["id"], []))]
                if not ok:
                    short += 1
                    continue
                last = set().union(*recent[m][-2:]) if recent[m] else set()
                pick = next((r for r in ok if not (kinds & set(json.loads(r["tags"])) & last)), ok[0])
                recent[m].append(kinds & set(json.loads(pick["tags"])))
                used.setdefault(pick["id"], []).append(d)
                pools[m].remove(pick)
                pools[m].append(pick)
                c.execute("INSERT INTO plan(date,meal,recipe_id,servings,position) VALUES(?,?,?,?,?)",
                          (d.isoformat(), m, pick["id"], servings, MEALS.index(m)))
                added += 1
    return {"added": added, "unfilled": short}


# ---------- shopping lists ----------

SUBRECIPE = re.compile(r"\brecipe\b|\((?:see|page)\b|(?:follows|precedes)\)", re.I)


SKIP = re.compile(r"(?:(?:ice|iced|cold|hot|warm|boiling|lukewarm|cool|tap) )*(?:water|ice cube)s?$|plus$|inche?s? |toppings?$|item$")


def gather(plan_rows):
    """Add up every ingredient of the given [(recipe, factor)]."""
    staples = {ing.key(s) for s in db.setting("staples")} | {s.lower() for s in db.setting("staples")}
    shelf = {k for k, item in pantry.shelf().items() if item}
    out = {}
    for r, factor in plan_rows:
        for kind, text in json.loads(r["ingredients"]):
            if kind != "i":
                continue
            p = ing.parse(text)
            make = bool(re.search(r"\brecipe\b", text, re.I))
            k = p["key"]
            if SKIP.match(k):
                continue
            if re.search(r"\bsalt\b", k) and "pepper" in k:
                k, p["name"] = "salt and pepper", "Salt and pepper"
            if make:
                p["name"] = re.sub(r"\brecipes?\b(?: for)?\s*", "", p["name"], flags=re.I).strip() or p["raw"]
                k = "make " + k
            it = out.setdefault(k, {"key": k, "names": {}, "amounts": [], "used_in": [], "sizes": set(), "make": make, "unit": p["unit"]})
            it["names"][p["name"]] = it["names"].get(p["name"], 0) + 1
            it["amounts"].append((p["qty"] * factor if p["qty"] is not None else None, p["unit"]))
            if p["size"] and p["unit"] in ("can", "jar", "package", "box", "bag", "bottle", "container", "tub", "carton"):
                it["sizes"].add(p["size"])
            if r["title"] not in it["used_in"]:
                it["used_in"].append(r["title"])
    items = []
    for k, it in out.items():
        name = min(it["names"], key=lambda n: (-it["names"][n], len(n)))
        total, unknown = ing.combine(it["amounts"])
        total = [(ing.shop_round(q, u), u) for q, u in total]
        count = 1
        if len(total) == 1 and total[0][1] in ("", "can", "jar", "package", "box", "bag", "bottle", "bunch", "head", "loaf", "carton", "tub", "container"):
            count = min(99, ing.whole(total[0][0]))
        parts = []
        for q, u in total:
            parts.append(str(ing.whole(q)) if u == "" else ing.fmt_amount(q, u))
        amount = " + ".join(parts)
        if len(it["sizes"]) == 1 and amount:
            amount += f" ({next(iter(it['sizes']))})"
        items.append({"key": k, "name": name[:1].upper() + name[1:], "amount": amount, "count": count,
                      "aisle": "Make ahead" if it["make"] else ing.aisle(k, it["unit"]), "have": int(k in staples or it["make"] or pantry.on_shelf(k, shelf)), "used_in": it["used_in"]})
    return items


def build_list(name, start=None, end=None, recipe_ids=None, meals=None, list_id=None):
    rows = []
    if start:
        span(start, end)
        for e in entries(start, end):
            if e["recipe_id"] and (not meals or e["meal"] in meals):
                r = db.one("SELECT title,ingredients,servings FROM recipes WHERE id=?", e["recipe_id"])
                rows.append((r, e["servings"] / r["servings"] if r["servings"] else 1))
        if not rows:
            raise ValueError("No recipes are planned on those days yet.")
    for x in recipe_ids or []:
        r = db.one("SELECT title,ingredients,servings FROM recipes WHERE id=? AND hidden=0", int(x["id"]))
        if r:
            s = x.get("servings")
            rows.append((r, max(.05, min(100, float(s))) / r["servings"] if s and r["servings"] else 1))
    items = gather(rows)
    with db.tx() as c:
        if list_id:
            if not c.execute("SELECT 1 FROM lists WHERE id=?", (list_id,)).fetchone():
                raise KeyError
        else:
            list_id = c.execute("INSERT INTO lists(name,start,end) VALUES(?,?,?)", ((name or "Shopping list")[:100], start, end)).lastrowid
        for i in items:
            c.execute("INSERT INTO list_items(list_id,key,name,amount,count,aisle,have,used_in) VALUES(?,?,?,?,?,?,?,?)",
                      (list_id, i["key"], i["name"], i["amount"], i["count"], i["aisle"], i["have"], json.dumps(i["used_in"], ensure_ascii=False)))
    return list_id


def get_list(lid):
    l = db.one("SELECT * FROM lists WHERE id=?", lid)
    if not l:
        raise KeyError
    order = ing.AISLE_ORDER + ["Make ahead"]
    items = db.rows("SELECT * FROM list_items WHERE list_id=?", lid)
    for i in items:
        i["used_in"] = json.loads(i["used_in"])
    items.sort(key=lambda i: (order.index(i["aisle"]) if i["aisle"] in order else 98, i["name"].lower()))
    return {**l, "items": items}


def add_item(lid, text):
    p = ing.parse(str(text)[:200])
    if not p["raw"]:
        raise ValueError("Type something to add.")
    amount = ing.fmt_amount(p["qty"], p["unit"]) if p["unit"] else ""
    count = ing.whole(p["qty"]) if p["qty"] and (not p["unit"] or p["unit"] in ("can", "jar", "box", "bag", "package", "bottle")) else 1
    with db.tx() as c:
        if not c.execute("SELECT 1 FROM lists WHERE id=?", (lid,)).fetchone():
            raise KeyError
        return c.execute("INSERT INTO list_items(list_id,key,name,amount,count,aisle,manual) VALUES(?,?,?,?,?,?,1)",
                         (lid, p["key"], p["name"][:1].upper() + p["name"][1:], amount or (str(count) if count > 1 else ""), min(99, count), ing.aisle(p["key"], p["unit"]))).lastrowid


def change_item(iid, d):
    row = {}
    for k in ("checked", "have"):
        if k in d:
            row[k] = int(bool(d[k]))
    if "name" in d:
        row["name"] = str(d["name"]).strip()[:200]
        if not row["name"]:
            raise ValueError("The item needs a name.")
    if "amount" in d:
        row["amount"] = str(d["amount"]).strip()[:80]
        m = re.fullmatch(r"\d{1,2}", row["amount"])
        if m:
            row["count"] = max(1, int(m[0]))
    if row:
        with db.tx() as c:
            if not c.execute("UPDATE list_items SET " + ",".join(f"{k}=?" for k in row) + " WHERE id=?", [*row.values(), iid]).rowcount:
                raise KeyError
