// CookTracker web app: no build step, no outside libraries.
const $ = (s, r = document) => r.querySelector(s);
const main = $("#main");

/** h("div.cls", {onclick, ...}, children) — text is always set as text, never as HTML. */
function h(tag, props, ...kids) {
  if (props === null || typeof props !== "object" || props instanceof Node || Array.isArray(props)) { kids.unshift(props); props = {}; }
  const [name, ...cls] = tag.split(".");
  const el = document.createElement(name || "div");
  if (cls.length) el.className = cls.join(" ");
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k in el && !k.startsWith("aria") && k !== "list" && k !== "form") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...kids.flat(9).filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}

async function api(method, path, body) {
  let r;
  try {
    r = await fetch("/api" + path, { method, headers: body || method !== "GET" ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : method === "GET" ? undefined : "{}" });
  } catch { throw new Error("Can't reach CookTracker. Check that this device is on the home network."); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || "That didn't work.");
  return d;
}
const get = (p) => api("GET", p), post = (p, b) => api("POST", p, b || {}), put = (p, b) => api("PUT", p, b), del = (p) => api("DELETE", p);

let toastTimer;
function toast(msg, err) {
  const t = $("#toast");
  t.textContent = msg; t.className = "on" + (err ? " err" : "");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = ""), err ? 7000 : 3500);
}
/** Wrap a handler: disables its button while it runs and shows errors. */
const act = (fn) => async (e) => {
  const b = e?.currentTarget?.tagName === "BUTTON" ? e.currentTarget : e?.submitter;
  e?.preventDefault?.();
  if (b) b.disabled = true;
  try { await fn(e); } catch (x) { toast(x.message, true); } finally { if (b) b.disabled = false; }
};

let S = { servings: 4, meals: ["Breakfast", "Lunch", "Dinner"], staples: [], share_code: "", store: "", week_start: 0 };
const MEALS = ["Breakfast", "Lunch", "Dinner", "Dessert", "Snack"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// ---------- dates (always local days, as YYYY-MM-DD) ----------
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const toDate = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d, 12); };
const plus = (s, n) => { const d = toDate(s); d.setDate(d.getDate() + n); return iso(d); };
const today = () => iso(new Date());
const weekOf = (s) => plus(s, -((toDate(s).getDay() - S.week_start + 7) % 7));
const nice = (s, o = { weekday: "short", month: "short", day: "numeric" }) => toDate(s).toLocaleDateString(undefined, o);
const mins = (n) => (!n ? "" : n < 60 ? `${n} min` : `${Math.floor(n / 60)} h${n % 60 ? ` ${n % 60} min` : ""}`);
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? "" : "s"}`;

function dialog(title, ...kids) {
  const d = h("dialog", { "aria-label": title }, h("div.in", h("div.top", h("h2", title), h("button.btn.icon.quiet", { type: "button", "aria-label": "Close", onclick: () => d.close() }, "×")), kids));
  d.addEventListener("close", () => d.remove());
  d.addEventListener("click", (e) => { if (e.target === d) d.close(); });
  document.body.append(d); d.showModal();
  return d;
}
function confirmBox(title, text, yes, fn) {
  const d = dialog(title, h("p", text), h("div.row", h("button.btn.main", { onclick: act(async () => { await fn(); d.close(); }) }, yes), h("button.btn", { onclick: () => d.close() }, "Cancel")));
}
const opts = (list, cur) => list.map((o) => { const [v, t] = Array.isArray(o) ? o : [o, o]; return h("option", { value: v, selected: String(v) === String(cur ?? "") }, t); });
const field = (label, input) => h("label.f", label, input);
function stepper(n, onchange, label = "servings") {
  const out = h("output", String(n));
  const go = (k) => () => { n = Math.max(1, Math.min(200, n + k)); out.textContent = n; onchange(n); };
  return h("span.stepper", { role: "group", "aria-label": label }, h("button", { type: "button", "aria-label": `Fewer ${label}`, onclick: go(-1) }, "−"), out, h("button", { type: "button", "aria-label": `More ${label}`, onclick: go(1) }, "+"));
}
function photo(src, alt, cls) {
  const i = h("img", { src, alt, loading: "lazy", referrerPolicy: "no-referrer" });
  if (cls) i.className = cls;
  return i;
}

// ---------- recipes ----------
let F = { q: "", category: "", book: "", tag: "", maxtime: "", sort: "", favorite: "", review: "", page: 1 };
let facets = null;

function card(r) {
  const pic = h("div.pic", { "aria-hidden": "true" });
  const letter = () => (pic.textContent = r.title.replace(/[^\p{L}]/gu, "")[0] || "·");
  if (r.image) { const i = photo(r.image, ""); i.onerror = letter; pic.append(i); } else letter();
  const heart = h("button.heart", { "aria-pressed": String(!!r.favorite), "aria-label": `Favourite: ${r.title}`, onclick: act(async (e) => {
    e.stopPropagation(); r.favorite = r.favorite ? 0 : 1; await put(`/recipes/${r.id}`, { favorite: r.favorite }); heart.setAttribute("aria-pressed", String(!!r.favorite)); facets = null;
  }) }, "♥");
  return h("div.card", h("a", { href: `#/recipe/${r.id}`, style: "color:inherit;text-decoration:none" }, pic, h("div.txt", h("b", r.title),
    h("span.small.soft", [r.category, mins(r.total)].filter(Boolean).join(" · ")), h("span.small.soft", r.source_name || "Your recipe"))), heart);
}

async function recipesView() {
  facets ??= await get("/facets");
  const grid = h("div.grid"), count = h("p.soft"), pager = h("div.pager"), chips = h("div.chips", { role: "group", "aria-label": "Category" });
  let run = 0;
  async function load(page = 1) {
    F.page = page;
    const mine = ++run;
    const d = await get("/recipes?" + new URLSearchParams(Object.entries(F).filter(([, v]) => v)));
    if (mine !== run) return;
    count.textContent = plural(d.total, "recipe");
    grid.replaceChildren(...d.recipes.map(card));
    if (!d.total) grid.replaceChildren(h("div.empty", { style: "grid-column:1/-1" }, h("h2", facets.total ? "Nothing matches" : "No recipes yet"),
      h("p", facets.total ? "Try fewer words or clear the filters." : "Your cookbooks may still be importing. You can watch progress under Cookbooks.")));
    pager.replaceChildren(...(d.pages > 1 ? [h("button.btn", { disabled: page <= 1, onclick: () => { load(page - 1); scrollTo(0, 0); } }, "Previous"), h("span.soft", `Page ${page} of ${d.pages}`),
      h("button.btn", { disabled: page >= d.pages, onclick: () => { load(page + 1); scrollTo(0, 0); } }, "Next")] : []));
  }
  const reload = () => load(1).catch((e) => toast(e.message, true));
  function drawChips() {
    const chip = (label, on, fn) => h("button.chip", { "aria-pressed": String(on), onclick: () => { fn(); drawChips(); reload(); } }, label);
    chips.replaceChildren(chip("All", !F.category && !F.favorite && !F.review, () => Object.assign(F, { category: "", favorite: "", review: "" })),
      chip("♥ Favourites", !!F.favorite, () => (F.favorite = F.favorite ? "" : "1")),
      ...facets.categories.map((c) => chip(c.name, F.category === c.name, () => (F.category = F.category === c.name ? "" : c.name))),
      ...(facets.review ? [chip(`Needs a check (${facets.review})`, !!F.review, () => (F.review = F.review ? "" : "1"))] : []));
  }
  drawChips();
  let t;
  const sel = (k, label, list) => h("select", { "aria-label": label, onchange: (e) => { F[k] = e.target.value; reload(); } }, opts(list, F[k]));
  main.replaceChildren(
    h("div.head", h("h1.grow", "Recipes"), h("button.btn", { onclick: act(async () => { const d = await get("/recipes?" + new URLSearchParams({ ...Object.fromEntries(Object.entries(F).filter(([, v]) => v)), sort: "random", page: 1 })); if (d.recipes[0]) location.hash = `#/recipe/${d.recipes[0].id}`; }) }, "Surprise me"), h("a.btn.main", { href: "#/add" }, "Add a recipe")),
    h("div.filters", h("input.wide", { type: "search", placeholder: "Search by name or ingredient, e.g. chicken lime", "aria-label": "Search recipes", value: F.q, oninput: (e) => { F.q = e.target.value; clearTimeout(t); t = setTimeout(reload, 220); } }),
      sel("book", "Cookbook", [["", "All cookbooks"], ...facets.books.map((b) => [b.id, b.name])]),
      sel("tag", "Type", [["", "Any ingredient or method"], ...facets.tags.map((x) => [x.name, `${x.name} (${x.n})`])]),
      sel("maxtime", "Time", [["", "Any time"], [20, "20 minutes or less"], [30, "30 minutes or less"], [45, "45 minutes or less"], [60, "1 hour or less"]]),
      sel("sort", "Sort", [["", "Suggested"], ["title", "A to Z"], ["quick", "Quickest first"], ["new", "Newest first"], ["random", "Shuffle"]])),
    chips, count, h("div", { style: "height:.8rem" }), grid, pager);
  await load(F.page);
}

async function recipeView(id) {
  const r = await get(`/recipes/${id}`);
  let servings = r.servings || null;
  const ings = h("ul.ings");
  const draw = () => ings.replaceChildren(...r.ingredients.map(([k, t]) => k === "h" ? h("li.h", t) : h("li", h("label", h("input", { type: "checkbox" }), h("span", scale(t, servings && r.servings ? servings / r.servings : 1))))));
  draw();
  const heart = h("button.btn", { "aria-pressed": String(!!r.favorite), onclick: act(async () => { r.favorite = r.favorite ? 0 : 1; await put(`/recipes/${id}`, { favorite: r.favorite }); paint(); facets = null; }) });
  const paint = () => { heart.textContent = r.favorite ? "♥ Favourite" : "♡ Favourite"; heart.style.color = r.favorite ? "var(--heart)" : ""; heart.setAttribute("aria-pressed", String(!!r.favorite)); };
  paint();
  const facts = [["Makes", r.yield], ["Prep", mins(r.prep)], ["Cook", mins(r.cook)], ["Total", mins(r.total)]].filter(([, v]) => v);
  const big = r.image ? photo(r.image.startsWith("/img/") ? r.image + "?big=1" : r.image, "") : null;
  if (big) big.onerror = () => { big.parentElement?.classList.add("nopic"); big.remove(); };
  const notes = h("textarea", { rows: 3, value: r.notes || "", placeholder: "What you changed, who liked it…", "aria-label": "Your notes", onchange: act(async (e) => { await put(`/recipes/${id}`, { notes: e.target.value }); toast("Note saved"); }) });
  main.replaceChildren(h("article.recipe",
    h("a.noprint", { href: "#/recipes" }, "← All recipes"),
    r.review ? h("div.note.noprint.row", h("span.grow", { style: "flex:1" }, "This one was hard to read from the book, so some lines may be out of place. Compare it with the original, then edit it or mark it as fine."),
      h("button.btn", { onclick: act(async () => { await put(`/recipes/${id}`, { review: 0 }); facets = null; route(); }) }, "Looks fine")) : null,
    h("div.hero" + (big ? "" : ".nopic"), h("div.stack", h("h1", r.title),
      h("p.soft", r.source_name ? "From " : "", r.url ? h("a", { href: r.url, target: "_blank", rel: "noopener noreferrer" }, r.source_name || "the web") : r.source_name || "", r.page ? `, page ${r.page}` : ""),
      facts.length ? h("dl.facts", facts.map(([a, b]) => h("div", h("dt", a), h("dd", b)))) : null,
      r.description ? h("p", { style: "max-width:65ch" }, r.description) : null,
      h("div.row.noprint", h("button.btn.main", { onclick: () => planDialog(r, servings) }, "Add to menu plan"), h("button.btn", { onclick: () => shopDialog(r, servings) }, "Add to shopping list"), heart,
        h("a.btn", { href: `#/edit/${id}` }, "Edit"), h("button.btn", { onclick: () => print() }, "Print"),
        r.page_image ? h("button.btn", { onclick: () => { const d = dialog(`Page ${r.page}`, photo(`/page/${id}`, `Original page ${r.page}`)); d.style.width = "min(900px,96vw)"; } }, "See original page") : null)), big),
    h("div.cook", h("section.panel", h("div.row", { style: "justify-content:space-between" }, h("h2", "Ingredients"),
      r.servings ? h("span.row.noprint", h("span.small.soft", "Servings"), stepper(servings, (n) => { servings = n; draw(); })) : null), ings),
      h("section.panel", h("h2", "Method"), h("p.small.soft.noprint", "Tap a step to cross it off."), h("ol.steps", r.steps.map((s) => h("li", { onclick: (e) => e.currentTarget.classList.toggle("done") }, h("span", s)))),
        r.nutrition ? h("p.small.soft", { style: "margin-top:1rem" }, r.nutrition) : null)),
    h("section.panel.stack", h("h2", "Your notes"), notes),
    h("div.noprint", h("button.btn.quiet.danger", { onclick: () => confirmBox("Remove this recipe?", `“${r.title}” will be removed from CookTracker and from any menu plans.`, "Remove recipe", async () => { await del(`/recipes/${id}`); facets = null; location.hash = "#/recipes"; toast("Recipe removed"); }) }, "Remove recipe"))));
}

// amounts: "1 1/2 cups" etc.
const NUM = "(?:\\d+ \\d+\\/\\d+|\\d+\\/\\d+|\\d*\\.\\d+|\\d+)";
const QTY = new RegExp(`^((?:about |scant |heaping |generous )?)(${NUM})(?:(\\s*(?:-|–|to|or)\\s*)(${NUM}))?(?![\\d\\/])`, "i");
const val = (s) => s.split(" ").reduce((t, p) => { const [a, b] = p.split("/"); return t + (b ? a / b : +a); }, 0);
const FR = [[0, ""], [1 / 8, "⅛"], [1 / 4, "¼"], [1 / 3, "⅓"], [3 / 8, "⅜"], [1 / 2, "½"], [5 / 8, "⅝"], [2 / 3, "⅔"], [3 / 4, "¾"], [7 / 8, "⅞"], [1, "+"]];
function fmt(n) {
  if (n >= 10) return String(Math.round(n));
  let w = Math.floor(n + 1e-6);
  let f = FR.reduce((a, b) => (Math.abs(b[0] - (n - w)) < Math.abs(a[0] - (n - w)) ? b : a));
  if (f[1] === "+") { w++; f = FR[0]; }
  return !w && !f[1] ? String(+n.toPrecision(2)) : (w || "") + f[1];
}
function scale(t, k) {
  return t.replace(QTY, (_, pre, a, sep, b) => { const m = t.slice(_.length).match(/^\s*(?:g|kg|ml)\b/); const f = (x) => (m ? String(Math.round(val(x) * k * 10) / 10) : fmt(val(x) * k)); return pre + f(a) + (b ? (k === 1 ? sep : " to ") + f(b) : ""); });
}

function planDialog(r, servings) {
  const date = h("input", { type: "date", value: today(), required: true }), meal = h("select", opts(MEALS, { Breakfast: "Breakfast", Dessert: "Dessert", Snack: "Snack" }[r.category] || "Dinner"));
  let n = servings || S.servings;
  const d = dialog("Add to menu plan", h("p", r.title), h("form.stack", { onsubmit: act(async () => { await post("/plan", { date: date.value, meal: meal.value, recipe_id: r.id, servings: n }); d.close(); toast(`Added to ${nice(date.value)}`); }) },
    h("div.fields", field("Day", date), field("Meal", meal)), h("div.row", h("span", "Servings"), stepper(n, (x) => (n = x))), h("div", h("button.btn.main", "Add to plan"))));
}
async function shopDialog(r, servings) {
  const lists = await get("/lists").catch(() => []);
  const sel = h("select", opts([...lists.map((l) => [l.id, l.name]), ["", "New list"]], lists[0]?.id ?? ""));
  const d = dialog("Add to shopping list", h("p", r.title + (servings ? ` for ${servings}` : "")), h("form.stack", { onsubmit: act(async () => {
    const x = await post("/lists", { name: r.title, list_id: sel.value ? +sel.value : undefined, recipes: [{ id: r.id, servings }] }); d.close(); toast("Ingredients added"); location.hash = `#/shop/${x.id}`;
  }) }, field("List", sel), h("div", h("button.btn.main", "Add ingredients"))));
}

// ---------- editor, clipping, adding ----------
function editor(r, save, label) {
  const i = (k, type = "text", more = {}) => h("input", { type, value: r[k] ?? "", ...more });
  const e = { title: i("title", "text", { required: true, maxLength: 200 }), yield: i("yield"), servings: i("servings", "number", { min: 1, max: 500 }), prep: i("prep", "number", { min: 0 }), cook: i("cook", "number", { min: 0 }), total: i("total", "number", { min: 0 }),
    category: h("select", opts(facets?.all_categories || ["Main"], r.category || "Main")), tags: h("input", { type: "text", value: (r.tags || []).join(", ") }),
    description: h("textarea", { rows: 3, value: r.description || "" }),
    ingredients: h("textarea", { rows: 12, required: true, value: (r.ingredients || []).map(([k, t]) => (k === "h" ? `# ${t}` : t)).join("\n") }),
    steps: h("textarea", { rows: 12, value: (r.steps || []).join("\n\n") }), image: r.source === "book" ? null : i("image", "url", { placeholder: "https://…" }) };
  const num = (x) => (x.value ? +x.value : null);
  return h("form.panel.stack", { onsubmit: act(async () => save({ title: e.title.value, yield: e.yield.value, servings: num(e.servings), prep: num(e.prep), cook: num(e.cook), total: num(e.total), category: e.category.value,
    tags: e.tags.value.split(",").map((x) => x.trim()).filter(Boolean), description: e.description.value,
    ingredients: e.ingredients.value.split("\n").map((x) => x.trim()).filter(Boolean).map((x) => (x.startsWith("#") ? ["h", x.replace(/^#+\s*/, "")] : ["i", x])),
    steps: e.steps.value.split(/\n\s*\n|\n(?=\d+[.)]\s)/).map((x) => x.replace(/^\d+[.)]\s+/, "").trim()).filter(Boolean), ...(e.image ? { image: e.image.value } : {}) })) },
    field("Title", e.title), h("div.fields", field("Servings", e.servings), field("Makes", e.yield), field("Prep (minutes)", e.prep), field("Cook (minutes)", e.cook), field("Total (minutes)", e.total), field("Category", e.category)),
    h("div.cols", h("div.stack", field("Ingredients", e.ingredients), h("p.small.soft", "One per line. Start a line with # for a heading, like “# Sauce”.")), h("div.stack", field("Method", e.steps), h("p.small.soft", "Leave a blank line between steps."))),
    field("Description", e.description), field("Tags", e.tags), e.image ? field("Photo address", e.image) : null, h("div.row", h("button.btn.main", label), h("button.btn", { type: "button", onclick: () => history.back() }, "Cancel")));
}
async function editView(id) {
  facets ??= await get("/facets");
  const r = await get(`/recipes/${id}`);
  main.replaceChildren(h("div.head", h("h1", "Edit recipe")), editor(r, async (d) => { await put(`/recipes/${id}`, d); facets = null; location.hash = `#/recipe/${id}`; toast("Recipe saved"); }, "Save recipe"));
}
async function draftView(r) {
  facets ??= await get("/facets");
  main.replaceChildren(h("div.head", h("h1.grow", "Check and save"), r.url ? h("a", { href: r.url, target: "_blank", rel: "noopener noreferrer" }, r.source_name || r.url) : null),
    editor(r, async (d) => { const x = await post("/recipes", { ...d, url: r.url, source_name: r.source_name, nutrition: r.nutrition }); facets = null; location.hash = `#/recipe/${x.id}`; toast(x.existed ? "You already had this recipe, so nothing was added" : "Recipe saved"); }, "Save recipe"));
  scrollTo(0, 0);
}
const CLIP = (base) => `(function(){var f=null;function w(n,d){if(f||!n||d>8||typeof n!='object')return;if(Array.isArray(n)){n.forEach(function(x){w(x,d+1)});return}var t=[].concat(n['@type']);if(t.indexOf('Recipe')>-1&&(n.recipeIngredient||n.ingredients)){f=n;return}['@graph','mainEntity','mainEntityOfPage','itemListElement','item'].forEach(function(k){w(n[k],d+1)})}document.querySelectorAll('script[type="application/ld+json"]').forEach(function(s){try{w(JSON.parse(s.textContent),0)}catch(e){}});if(!f){alert('CookTracker could not find a recipe on this page. Open the recipe itself first.');return}var o={'@type':'Recipe'};['name','description','recipeIngredient','ingredients','recipeInstructions','recipeYield','prepTime','cookTime','totalTime','image','nutrition'].forEach(function(k){if(f[k])o[k]=f[k]});var u='${base}/#/clip='+encodeURIComponent(JSON.stringify({url:location.origin+location.pathname,data:o}));window.open(u,'_blank')||(location.href=u)})()`;

async function addView() {
  facets ??= await get("/facets");
  const url = h("input", { type: "url", placeholder: "https://…", required: true }), text = h("textarea", { rows: 9, required: true, placeholder: "Paste the whole recipe: title, ingredients and method" });
  main.replaceChildren(h("div.head", h("h1", "Add a recipe")), h("div.cols",
    h("section.panel.stack", h("h2", "From Allrecipes"), h("p", "Allrecipes blocks apps from fetching its pages, so you save recipes from your own browser with one click."),
      h("p", "Drag this button to your bookmarks bar:"), h("div", h("a.bookmark", { href: "javascript:" + encodeURIComponent(CLIP(location.origin)), onclick: (e) => { e.preventDefault(); toast("Drag this button up to your bookmarks bar, don't click it here."); } }, "Save to CookTracker")),
      h("ol.how", h("li", "Show the bookmarks bar with Ctrl+Shift+B (⌘+Shift+B on a Mac)."), h("li", "Open a recipe on ", h("a", { href: "https://www.allrecipes.com/", target: "_blank", rel: "noopener noreferrer" }, "allrecipes.com"), "."), h("li", "Click “Save to CookTracker”, check it, and save.")),
      h("p.small.soft", "It also works on most other recipe sites. On a phone, copy the recipe's text and paste it below.")),
    h("section.panel", h("form.stack", { onsubmit: act(async () => draftView(await post("/preview", { url: url.value.trim() }))) }, h("h2", "From a link"), h("p", "For recipe sites that allow it."), field("Web address", url), h("div", h("button.btn.main", "Get recipe")))),
    h("section.panel", h("form.stack", { onsubmit: act(async () => draftView(await post("/preview", { text: text.value }))) }, h("h2", "Paste text"), field("Recipe text", text), h("div", h("button.btn.main", "Read recipe")))),
    h("section.panel.stack", h("h2", "Type your own"), h("p", "Family recipes, or something off the back of a box."), h("div", h("button.btn.main", { onclick: () => draftView({ servings: S.servings }) }, "Start a blank recipe")))));
}

// ---------- menu plan ----------
let P = { view: localStorage.planView || "week", date: today() };
function monthSpan(s) {
  const d = toDate(s), first = iso(new Date(d.getFullYear(), d.getMonth(), 1, 12)), last = iso(new Date(d.getFullYear(), d.getMonth() + 1, 0, 12));
  return { first, last, start: weekOf(first), end: plus(weekOf(last), 6) };
}
async function planView() {
  const m = monthSpan(P.date), week = P.view === "week";
  const start = week ? weekOf(P.date) : m.start, end = week ? plus(start, 6) : m.end;
  const es = await get(`/plan?start=${start}&end=${end}`);
  const move = (k) => { if (week) P.date = plus(P.date, 7 * k); else { const d = toDate(P.date); P.date = iso(new Date(d.getFullYear(), d.getMonth() + k, 1, 12)); } planView().catch((e) => toast(e.message, true)); };
  const title = week ? `${nice(start, { month: "long", day: "numeric" })} to ${nice(end, { month: "long", day: "numeric" })}` : nice(P.date, { month: "long", year: "numeric" });
  const tab = (v, t) => h("button.chip", { "aria-pressed": String(P.view === v), onclick: () => { P.view = localStorage.planView = v; planView(); } }, t);
  const range = week ? { start, end } : { start: m.first, end: m.last };
  main.replaceChildren(h("div.head", h("h1.grow", title), h("div.row.noprint", tab("week", "Week"), tab("month", "Month"),
    h("button.btn.icon", { "aria-label": "Earlier", onclick: () => move(-1) }, "‹"), h("button.btn", { onclick: () => { P.date = today(); planView(); } }, "Today"), h("button.btn.icon", { "aria-label": "Later", onclick: () => move(1) }, "›"))),
    h("div.row.noprint", { style: "margin-bottom:1.2rem" }, h("button.btn.main", { onclick: () => fillDialog(range) }, "Plan meals for me"), h("button.btn", { onclick: () => buildDialog(range) }, "Make shopping list"),
      h("button.btn", { onclick: () => copyDialog(range) }, week ? "Repeat this week" : "Repeat a week"), h("button.btn", { onclick: () => print() }, "Print"), h("button.btn.quiet.danger", { onclick: () => clearDialog(range) }, "Clear…")),
    week ? weekGrid(start, es) : monthGrid(m, es));
}
function mealButton(e) {
  return h("button.meal" + (e.recipe_id ? "" : ".memo"), { draggable: true, title: e.title || e.note, ondragstart: (x) => { x.dataTransfer.setData("text/plain", "plan:" + e.id); x.stopPropagation(); }, onclick: (x) => { x.stopPropagation(); entryDialog(e); } },
    e.title || e.note, e.recipe_id && P.view === "week" ? h("span.small", [`Serves ${e.servings}`, mins(e.total)].filter(Boolean).join(" · ")) : null);
}
const drop = (date, meal) => ({
  ondragover: (e) => { e.preventDefault(); e.currentTarget.classList.add("over"); }, ondragleave: (e) => e.currentTarget.classList.remove("over"),
  ondrop: act(async (e) => { e.currentTarget.classList.remove("over"); const m = e.dataTransfer.getData("text/plain").match(/^plan:(\d+)$/); if (m) { await put(`/plan/${m[1]}`, { date, ...(meal ? { meal } : {}) }); await planView(); } }),
});
function weekGrid(start, es) {
  return h("div.week", Array.from({ length: 7 }, (_, i) => plus(start, i)).map((d) => {
    const meals = MEALS.filter((m) => S.meals.includes(m) || es.some((e) => e.date === d && e.meal === m));
    return h("section.day" + (d === today() ? ".today" : ""), h("header", h("h3", nice(d, { weekday: "long" })), h("span.small.soft", nice(d, { month: "short", day: "numeric" }))),
      meals.map((m) => h("div.slot", drop(d, m), h("div.small", m, h("button.plus", { "aria-label": `Add ${m.toLowerCase()} on ${nice(d)}`, onclick: () => pickDialog(d, m) }, "+")), es.filter((e) => e.date === d && e.meal === m).map(mealButton))));
  }));
}
function monthGrid(m, es) {
  const out = [];
  for (let i = 0; i < 7; i++) out.push(h("div.dow", DAYS[(i + S.week_start) % 7].slice(0, 3)));
  for (let d = m.start; d <= m.end; d = plus(d, 1)) {
    const day = d, mine = es.filter((e) => e.date === day).sort((a, b) => MEALS.indexOf(a.meal) - MEALS.indexOf(b.meal));
    out.push(h("div.cell" + (day < m.first || day > m.last ? ".out" : "") + (day === today() ? ".today" : ""), { tabIndex: 0, role: "button", "aria-label": `${nice(day)}, ${plural(mine.length, "meal")}`, ...drop(day),
      onclick: () => { P.view = "week"; P.date = day; planView(); }, onkeydown: (e) => { if (e.key === "Enter" && e.target === e.currentTarget) e.currentTarget.click(); } }, h("span.small", String(toDate(day).getDate())), mine.map(mealButton)));
  }
  return h("div.month", out);
}
function pickDialog(date, meal) {
  const list = h("div.pick"), q = h("input", { type: "search", placeholder: "Search your recipes", "aria-label": "Search your recipes" });
  const cats = { Breakfast: "Breakfast", Dessert: "Dessert", Snack: "Snack" };
  let t, run = 0;
  const load = async () => {
    const mine = ++run, p = new URLSearchParams(q.value ? { q: q.value } : { sort: "random", category: cats[meal] || "Main" });
    const d = await get("/recipes?" + p);
    if (mine !== run) return;
    list.replaceChildren(...d.recipes.slice(0, 25).map((r) => h("button", { type: "button", onclick: act(async () => { await post("/plan", { date, meal, recipe_id: r.id, servings: S.servings }); box.close(); await planView(); }) },
      r.image ? photo(r.image, "", "th") : h("span.th"), h("span", h("b", r.title), h("br"), h("span.small.soft", [mins(r.total), r.source_name].filter(Boolean).join(" · "))))));
    if (!d.total) list.replaceChildren(h("p.soft", "No recipes match."));
  };
  q.oninput = () => { clearTimeout(t); t = setTimeout(() => load().catch((e) => toast(e.message, true)), 200); };
  const note = h("input", { type: "text", placeholder: "Leftovers, eating out, pizza night…", "aria-label": "Note", required: true });
  const box = dialog(`${meal}, ${nice(date)}`, q, list, h("form.row", { onsubmit: act(async () => { await post("/plan", { date, meal, note: note.value }); box.close(); await planView(); }) }, h("div", { style: "flex:1" }, note), h("button.btn", "Add note")));
  load().catch((e) => toast(e.message, true)); q.focus();
}
function entryDialog(e) {
  const date = h("input", { type: "date", value: e.date }), meal = h("select", opts(MEALS, e.meal));
  let n = e.servings;
  const d = dialog(e.title || e.note, e.recipe_id ? h("div", h("a.btn", { href: `#/recipe/${e.recipe_id}`, onclick: () => d.close() }, "Open recipe")) : null,
    h("form.stack", { onsubmit: act(async () => { await put(`/plan/${e.id}`, { date: date.value, meal: meal.value, servings: n }); d.close(); await planView(); }) }, h("div.fields", field("Day", date), field("Meal", meal)),
      e.recipe_id ? h("div.row", h("span", "Servings"), stepper(n, (x) => (n = x))) : null, h("div.row", h("button.btn.main", "Save"), h("button.btn.danger", { type: "button", onclick: act(async () => { await del(`/plan/${e.id}`); d.close(); await planView(); }) }, "Take off the plan"))));
}
const rangeInputs = (r) => { const a = h("input", { type: "date", value: r.start, required: true }), b = h("input", { type: "date", value: r.end, required: true }); return [a, b]; };
const mealChecks = (on) => { const set = new Set(on); return [set, h("div.row", MEALS.map((m) => h("label.c", h("input", { type: "checkbox", checked: set.has(m), onchange: (e) => (e.target.checked ? set.add(m) : set.delete(m)) }), m)))]; };
async function fillDialog(range) {
  facets ??= await get("/facets");
  const from = range.end < today() ? range.start : range.start < today() ? today() : range.start;
  const [a, b] = rangeInputs({ start: from, end: range.end }), [set, checks] = mealChecks(["Dinner"]);
  const len = (n, t) => h("button.chip", { type: "button", onclick: () => (b.value = plus(a.value, n - 1)) }, t);
  const src = h("select", opts([["all", "All recipes"], ["pantry", "What's in my pantry (3 or fewer to buy)"], ["favorites", "Favourites only"], ...facets.books.map((x) => ["b" + x.id, x.name])], "all")), tag = h("select", opts([["", "No preference"], ...facets.tags.map((x) => x.name)], "")), time = h("select", opts([["", "Any time"], [30, "30 minutes"], [45, "45 minutes"], [60, "1 hour"]], ""));
  const d = dialog("Plan meals for me", h("p.soft", "Fills the empty spots, mixes up the main ingredient, and doesn't repeat a dish within two weeks. Anything already planned stays."),
    h("form.stack", { onsubmit: act(async () => { const v = src.value; const x = await post("/plan/fill", { start: a.value, end: b.value, meals: [...set], source: v === "favorites" || v === "pantry" ? v : "all", book: v.startsWith("b") ? +v.slice(1) : undefined, tag: tag.value, maxtime: time.value });
      d.close(); await planView(); toast(`Planned ${plural(x.added, "meal")}` + (x.unfilled ? `. ${x.unfilled} left empty: not enough matching recipes` : "")); }) },
      h("div.fields", field("From", a), field("To", b)), h("div.chips", { style: "margin:0" }, len(7, "1 week"), len(14, "2 weeks"), len(28, "4 weeks"), len(91, "3 months")), checks,
      h("div.fields", field("Choose from", src), field("Prefer", tag), field("Weeknight limit", time)), h("div", h("button.btn.main", "Fill in meals"))));
}
function buildDialog(range) {
  const [a, b] = rangeInputs(range), [set, checks] = mealChecks(MEALS), name = h("input", { type: "text", value: `${nice(range.start, { month: "short", day: "numeric" })} to ${nice(range.end, { month: "short", day: "numeric" })}` });
  const d = dialog("Make shopping list", h("form.stack", { onsubmit: act(async () => { const x = await post("/lists", { name: name.value, start: a.value, end: b.value, meals: [...set] }); d.close(); location.hash = `#/shop/${x.id}`; }) },
    h("div.fields", field("From", a), field("To", b)), checks, field("List name", name), h("div", h("button.btn.main", "Make list"))));
}
function copyDialog(range) {
  const s = P.view === "week" ? range.start : weekOf(P.date), [a, b] = rangeInputs({ start: s, end: plus(s, 6) }), to = h("input", { type: "date", value: plus(s, 7), required: true }), times = h("input", { type: "number", min: 1, max: 26, value: 1 });
  const d = dialog("Repeat days", h("p.soft", "Copies these days forward. Meals already planned there are kept."), h("form.stack", { onsubmit: act(async () => { const x = await post("/plan/copy", { start: a.value, end: b.value, to: to.value, times: times.value }); d.close(); P.date = to.value; await planView(); toast(`Copied ${plural(x.added, "meal")}`); }) },
    h("div.fields", field("From", a), field("To", b), field("Start the copy on", to), field("How many times", times)), h("div", h("button.btn.main", "Copy meals"))));
}
function clearDialog(range) {
  const [a, b] = rangeInputs(range), [set, checks] = mealChecks(MEALS);
  const d = dialog("Clear planned meals", h("form.stack", { onsubmit: act(async () => { if (!set.size) throw new Error("Choose at least one meal."); const x = await post("/plan/clear", { start: a.value, end: b.value, meals: [...set] }); d.close(); await planView(); toast(`Cleared ${plural(x.removed, "meal")}`); }) },
    h("div.fields", field("From", a), field("To", b)), checks, h("div", h("button.btn.main", "Clear meals"))));
}

// ---------- shopping ----------
async function shopView(id) {
  const lists = await get("/lists");
  id = +id || lists[0]?.id;
  if (!id) return main.replaceChildren(h("div.head", h("h1", "Shopping")), h("div.panel.empty", h("h2", "No shopping lists yet"), h("p", "Plan some meals, then turn them into one list with everything added up."), h("div.row", h("a.btn.main", { href: "#/plan" }, "Go to menu plan"),
    h("button.btn", { onclick: act(async () => { const x = await post("/lists", { name: "Shopping list" }); location.hash = `#/shop/${x.id}`; }) }, "Start an empty list"))));
  const l = await get(`/lists/${id}`), need = l.items.filter((i) => !i.have), have = l.items.filter((i) => i.have), todo = need.filter((i) => !i.checked), unsent = todo.filter((i) => !i.sent_at);
  const redo = () => shopView(id).catch((e) => toast(e.message, true));
  const line = (i) => h("div.item" + (i.checked ? ".got" : ""), h("input", { type: "checkbox", checked: !!i.checked, "aria-label": `Got ${i.name}`, onchange: act(async (e) => { await put(`/items/${i.id}`, { checked: e.target.checked }); redo(); }) }),
    h("div.what", h("b", i.name), i.amount ? ` ${i.amount}` : "", i.used_in.length ? h("div.small.soft", i.used_in.slice(0, 3).join(", ") + (i.used_in.length > 3 ? ` and ${i.used_in.length - 3} more` : "")) : null), i.sent_at ? h("span.sent", "Sent") : null,
    h("button.btn.quiet.noprint", { onclick: act(async () => { await put(`/items/${i.id}`, { have: i.have ? 0 : 1 }); redo(); }) }, i.have ? "Need it" : "Have it"),
    h("button.btn.icon.quiet.noprint", { "aria-label": `Edit ${i.name}`, onclick: () => itemDialog(i, redo) }, "⋯"));
  const groups = [...new Set(need.map((i) => i.aisle))];
  const add = h("input", { type: "text", placeholder: "Add something else, e.g. 2 bags milk", "aria-label": "Add an item", required: true });
  main.replaceChildren(h("div.head", h("h1.grow", "Shopping")), h("div.split",
    h("nav.lists.noprint", { "aria-label": "Shopping lists" }, lists.map((x) => h("a", { href: `#/shop/${x.id}`, "aria-current": x.id === id ? "page" : undefined }, h("b", x.name), h("div.small.soft", x.todo ? `${plural(x.todo, "item")} to buy` : "All done"))),
      h("button.btn", { onclick: act(async () => { const x = await post("/lists", { name: "Shopping list" }); location.hash = `#/shop/${x.id}`; }) }, "New empty list")),
    h("section.panel", h("div.row", h("h2", { style: "flex:1" }, l.name), h("button.btn.main.noprint", { disabled: !unsent.length, onclick: () => sendDialog(l, unsent, redo) }, unsent.length || !l.items.length ? "Send to ShopTracker" : need.length ? "All sent" : "Nothing to buy"),
      need.some((i) => i.checked) ? h("button.btn.noprint", { onclick: act(async () => { const x = await post(`/lists/${id}/stock`); toast(x.added ? `Added ${plural(x.added, "item")} to your pantry` : "Those are already in your pantry"); }) }, "Put ticked items in pantry") : null,
      h("button.btn.noprint", { onclick: () => print() }, "Print"), h("button.btn.quiet.danger.noprint", { onclick: () => confirmBox("Delete this list?", `“${l.name}” will be deleted here. Items already sent to ShopTracker stay there.`, "Delete list", async () => { await del(`/lists/${id}`); location.hash = "#/shop"; route(); }) }, "Delete")),
      h("form.row.noprint", { style: "margin-top:1rem", onsubmit: act(async () => { await post(`/lists/${id}/items`, { text: add.value }); await shopView(id); $("#main form input")?.focus(); }) }, h("div", { style: "flex:1" }, add), h("button.btn", "Add")),
      h("div.aisles", groups.map((g) => h("div.aisle", h("h3", g), need.filter((i) => i.aisle === g).map(line)))), !l.items.length ? h("p.soft", { style: "padding:1.5rem 0" }, "Nothing on this list yet.") : null,
      have.length ? h("details.aisle", h("summary", `Already in the kitchen or homemade (${have.length})`), have.map(line)) : null)));
}
function itemDialog(i, done) {
  const name = h("input", { type: "text", value: i.name, required: true }), amount = h("input", { type: "text", value: i.amount });
  const d = dialog("Edit item", h("form.stack", { onsubmit: act(async () => { await put(`/items/${i.id}`, { name: name.value, amount: amount.value }); d.close(); done(); }) }, h("div.fields", field("Item", name), field("Amount", amount)),
    h("div.row", h("button.btn.main", "Save"), h("button.btn.danger", { type: "button", onclick: act(async () => { await del(`/items/${i.id}`); d.close(); done(); }) }, "Delete"))));
}
async function sendDialog(l, items, done) {
  if (!S.share_code) return dialog("Connect ShopTracker", h("p", "Add your ShopTracker share code first. In ShopTracker it's under Manage Lists → Share."), h("div", h("a.btn.main", { href: "#/settings", onclick: () => $("dialog")?.close() }, "Open settings")));
  let st = { stores: [] };
  try { st = await get("/shoptracker"); } catch (e) { return toast(e.message, true); }
  const store = h("input", { type: "text", value: S.store || st.stores[0] || "", required: true, placeholder: "Store name" }), chips = h("div.chips", { style: "margin:0" }, st.stores.map((s) => h("button.chip", { type: "button", onclick: () => (store.value = s) }, s)));
  const on = new Set(items.map((i) => i.id));
  const d = dialog("Send to ShopTracker", h("p", `These go on your shared ShopTracker list, so they show up on every phone using it.`), h("form.stack", { onsubmit: act(async () => {
    if (!on.size) throw new Error("Choose at least one item.");
    const x = await post(`/lists/${l.id}/send`, { store: store.value, item_ids: [...on] }); S.store = store.value; d.close(); toast(`Sent ${plural(x.sent, "item")} to ShopTracker`); done(); }) },
    field("Store", store), chips, h("div.pick", items.map((i) => h("label.c", { style: "padding:0 .4rem" }, h("input", { type: "checkbox", checked: true, onchange: (e) => (e.target.checked ? on.add(i.id) : on.delete(i.id)) }), h("span", i.name, i.amount ? h("span.soft", ` ${i.amount}`) : "")))),
    h("div", h("button.btn.main", "Send items"))));
}

// ---------- pantry ----------
let K = { category: "Main", missing: "", maxtime: "", favorite: "", use: [] };
async function pantryView(tab) {
  const d = await get("/pantry");
  tab = tab === "meals" && d.items.length ? "meals" : "shelf";
  K.use = K.use.filter((id) => d.items.some((i) => i.id === id));
  const link = (t, label) => h("button.chip", { "aria-pressed": String(tab === t), disabled: t === "meals" && !d.items.length, onclick: () => (location.hash = t === "meals" ? "#/pantry/meals" : "#/pantry") }, label);
  const body = h("div");
  main.replaceChildren(h("div.head", h("h1.grow", "Pantry"), h("div.row", link("shelf", `What I have (${d.items.length})`), link("meals", "What can I make?"))), body);
  await (tab === "meals" ? pantryMeals(body, d.items) : pantryShelf(body, d));
}
const dueIn = (s) => Math.round((toDate(s) - toDate(today())) / 864e5);
const dueText = (n) => (n < 0 ? "Past its date" : n === 0 ? "Use today" : n === 1 ? "Use by tomorrow" : `Use in ${n} days`);
function pantryShelf(body, d) {
  const redo = () => pantryView().catch((e) => toast(e.message, true));
  const text = h("input", { type: "text", required: true, placeholder: "e.g. chicken thighs, rice, 2 cans black beans", "aria-label": "Add to pantry" });
  const add = async (t) => { const x = await post("/pantry", { text: t }); await pantryView(); toast(x.added ? `Added ${plural(x.added, "item")}` : "Already in your pantry"); };
  const line = (i) => { const n = i.use_by ? dueIn(i.use_by) : null;
    return h("div.item", h("div.what", h("b", i.name), i.amount ? ` ${i.amount}` : "", n === null ? null : h("div.small" + (n <= 5 ? ".due" : ".soft"), n <= 14 ? dueText(n) : `Use by ${nice(i.use_by, { month: "short", day: "numeric" })}`)),
      h("button.btn.icon.quiet", { "aria-label": `Edit ${i.name}`, onclick: () => pantryDialog(i, redo) }, "⋯"),
      h("button.btn.icon.quiet", { "aria-label": `Used up: ${i.name}`, title: "Used up", onclick: act(async () => { await del(`/pantry/${i.id}`); await pantryView(); toast(`${i.name} taken out`); }) }, "×")); };
  const quick = h("div.chips", { style: "margin:0" }, d.common.map((c) => h("button.chip", { type: "button", onclick: act(async (e) => { const b = e.currentTarget; await post("/pantry", { text: c }); added++; b.remove(); }) }, "+ " + c)));
  let added = 0;
  const more = h("details", { open: d.items.length < 8 }, h("summary", "Tap in everyday things"), h("div.stack", { style: "margin-top:.8rem" }, quick, h("div", h("button.btn", { onclick: () => { redo(); if (added) toast(`Added ${plural(added, "item")}`); } }, "Done"))));
  body.replaceChildren(h("div.panel.stack", h("form.row", { onsubmit: act(async () => { await add(text.value); $("#main form input")?.focus(); }) }, h("div", { style: "flex:1;min-width:200px" }, text), h("button.btn.main", "Add")),
    h("p.small.soft", "Put commas between things. Salt, pepper and water are assumed; you can change that list under Settings."), d.common.length ? more : null),
    d.items.length ? h("div.shelves", [...new Set(d.items.map((i) => i.aisle))].map((a) => h("section.aisle", h("h3", a), d.items.filter((i) => i.aisle === a).map(line))))
      : h("div.empty", h("h2", "Your pantry is empty"), h("p", "Add what you have, and CookTracker finds meals you can make from it.")));
}
function pantryDialog(i, done) {
  const name = h("input", { type: "text", value: i.name, required: true }), amount = h("input", { type: "text", value: i.amount, placeholder: "Optional" }), by = h("input", { type: "date", value: i.use_by || "" });
  const d = dialog("Edit pantry item", h("form.stack", { onsubmit: act(async () => { await put(`/pantry/${i.id}`, { ...(name.value.trim() !== i.name ? { name: name.value } : {}), amount: amount.value, use_by: by.value }); d.close(); done(); }) },
    h("div.fields", field("Item", name), field("Amount", amount), field("Use by", by)), h("p.small.soft", "Meals that use up things within 5 days of their date are listed first."), h("div", h("button.btn.main", "Save"))));
}
async function pantryMeals(body, items) {
  facets ??= await get("/facets");
  const grid = h("div.grid.meals"), count = h("p.soft", { "aria-live": "polite" }), pager = h("div.pager"), picks = h("div.chips", { style: "margin:.8rem 0 0", role: "group", "aria-label": "Must use" }), sum = h("summary");
  let run = 0;
  async function load(page = 1) {
    const mine = ++run, d = await get("/pantry/meals?" + new URLSearchParams(Object.entries({ ...K, use: K.use.join(","), page }).filter(([, v]) => v !== "")));
    if (mine !== run) return;
    count.textContent = d.total ? `${plural(d.total, "recipe")}. ${d.ready ? `You have everything for ${d.ready}.` : "None where you have everything yet, so the closest come first."}` : "";
    grid.replaceChildren(...d.recipes.map((r) => { const c = card(r), t = r.missing.slice(0, 4).join(", ") + (r.missing.length > 4 ? ` and ${r.missing.length - 4} more` : "");
      c.append(h("div.match", h("div.small" + (r.missing.length ? "" : ".all"), r.missing.length ? h("span", h("b", "Need "), t) : "You have everything"), r.soon.length ? h("div.small.due", `Uses up ${r.soon.join(", ").toLowerCase()}`) : null,
        h("details.small", h("summary", `Uses ${plural(r.have.length, "thing")} you have`), h("ul", r.have.map((x) => h("li", x.name, x.from.toLowerCase() === x.name.toLowerCase() ? "" : h("span.soft", ` (your ${x.from.toLowerCase()})`))))),
        h("div.row", h("button.btn", { onclick: () => planDialog(r, r.servings) }, "Plan it"), r.missing.length ? h("button.btn", { onclick: act(() => shopDialog(r, r.servings)) }, "Shop for it") : null)));
      return c; }));
    if (!d.total) grid.replaceChildren(h("div.empty", { style: "grid-column:1/-1" }, h("h2", "No meals match"), h("p", "Allow more missing ingredients, choose another type, or add more to your pantry.")));
    pager.replaceChildren(...(d.pages > 1 ? [h("button.btn", { disabled: page <= 1, onclick: () => { load(page - 1); scrollTo(0, 0); } }, "Previous"), h("span.soft", `Page ${page} of ${d.pages}`), h("button.btn", { disabled: page >= d.pages, onclick: () => { load(page + 1); scrollTo(0, 0); } }, "Next")] : []));
  }
  const reload = () => load().catch((e) => toast(e.message, true));
  const sel = (k, label, list) => field(label, h("select", { onchange: (e) => { K[k] = e.target.value; reload(); } }, opts(list, K[k])));
  const draw = () => {
    sum.textContent = K.use.length ? `Must use: ${items.filter((i) => K.use.includes(i.id)).map((i) => i.name).join(", ")}` : "Choose something you want to use up";
    picks.replaceChildren(...[...items].sort((a, b) => (a.use_by || "9").localeCompare(b.use_by || "9")).map((i) => h("button.chip", { type: "button", "aria-pressed": String(K.use.includes(i.id)), onclick: () => { K.use = K.use.includes(i.id) ? K.use.filter((x) => x !== i.id) : [...K.use, i.id]; draw(); reload(); } }, i.name)));
  };
  draw();
  body.replaceChildren(h("div.panel", { style: "margin-bottom:1rem" }, h("div.fields", sel("category", "Type of dish", [["", "Anything"], ...facets.all_categories]), sel("missing", "Still to buy", [["0", "Nothing"], ["1", "1 thing at most"], ["2", "2 things at most"], ["3", "3 things at most"], ["", "Any number"]]),
    sel("maxtime", "Time", [["", "Any time"], [30, "30 minutes or less"], [45, "45 minutes or less"], [60, "1 hour or less"]]), sel("favorite", "From", [["", "All recipes"], ["1", "Favourites only"]])), h("details", { style: "margin-top:1rem" }, sum, picks)),
    count, h("div", { style: "height:.8rem" }), grid, pager);
  await load();
}

// ---------- cookbooks ----------
let poll;
async function booksView() {
  const box = h("div"), q = h("input", { type: "search", placeholder: "Find any EPUB or PDF in your ebook collection", "aria-label": "Find an ebook" }), hits = h("div");
  const label = { done: "Imported", queued: "Waiting", importing: "Importing…", failed: "Couldn't import", empty: "No recipes found", found: "Not imported" };
  async function draw() {
    const d = await get("/books"), busy = d.books.some((b) => ["queued", "importing"].includes(b.status)) || d.state.scanning, total = d.books.reduce((t, b) => t + b.recipe_count, 0);
    box.replaceChildren(h("p.soft", { style: "margin-bottom:1rem" }, `${plural(d.books.filter((b) => b.recipe_count).length, "cookbook")}, ${plural(total, "recipe")}. ` + (d.state.current ? `Reading ${d.state.current}…` : d.state.scanning ? "Looking through the ebook collection…" : "")),
      h("div.panel.scrollx", h("table", h("thead", h("tr", h("th", "Cookbook"), h("th.num", "Recipes"), h("th", "Status"), h("th"))), h("tbody", d.books.map((b) => h("tr", h("td", b.recipe_count ? h("a", { href: "#/recipes", onclick: () => Object.assign(F, { q: "", category: "", tag: "", maxtime: "", favorite: "", review: "", book: b.id, page: 1 }) }, b.title) : b.title, h("div.small.soft", [b.author, b.ext.toUpperCase()].filter(Boolean).join(" · "))),
        h("td.num", b.recipe_count ? String(b.recipe_count) : ""), h("td", label[b.status] || b.status, b.error ? h("div.small.soft", b.error) : null), h("td", ["queued", "importing"].includes(b.status) ? null : h("button.btn", { onclick: act(async () => { await post(`/books/${b.id}/import`); facets = null; await draw(); }) }, b.status === "done" ? "Import again" : "Try again"))))))));
    clearTimeout(poll);
    if (busy && location.hash.startsWith("#/books")) { facets = null; poll = setTimeout(() => draw().catch(() => {}), 2500); }
  }
  let t;
  q.oninput = () => { clearTimeout(t); t = setTimeout(act(async () => {
    const d = q.value.trim().length > 1 ? await get("/files?q=" + encodeURIComponent(q.value)) : [];
    hits.replaceChildren(...(d.length ? d.map((f) => h("div.item", h("div.what", h("b", f.name), h("div.small.soft", f.folder)), f.added ? h("span.sent", "Added") : h("button.btn", { onclick: act(async () => { await post("/books", { path: f.path }); q.value = ""; hits.replaceChildren(); await draw(); }) }, "Import"))) : q.value.trim().length > 1 ? [h("p.soft", "No EPUB or PDF files match.")] : []));
  }), 250); };
  main.replaceChildren(h("div.head", h("h1.grow", "Cookbooks"), h("button.btn", { onclick: act(async () => { const x = await post("/books/scan"); toast(x.new ? `Found ${plural(x.new, "new cookbook")}` : "No new cookbooks found"); await draw(); }) }, "Look for new cookbooks")), h("div.panel.stack", { style: "margin-bottom:1.2rem" }, q, hits), box);
  await draw();
}

// ---------- settings ----------
async function settingsView() {
  S = await get("/settings");
  const code = h("input", { type: "text", value: S.share_code, autocomplete: "off", spellcheck: false }), status = h("div"), staples = h("textarea", { rows: 8, value: S.staples.join("\n") }), ws = h("select", opts([[0, "Sunday"], [1, "Monday"]], S.week_start)), [set, checks] = mealChecks(S.meals);
  let n = S.servings;
  const check = async () => { if (!S.share_code) return status.replaceChildren(); status.replaceChildren(h("p.soft", "Checking…")); try { const s = await get("/shoptracker"); status.replaceChildren(h("p.note.ok", `Connected. ${plural(s.items, "item")} on the shared list now.`)); } catch (e) { status.replaceChildren(h("p.note", e.message)); } };
  const save = (fn, msg) => act(async () => { S = await put("/settings", fn()); toast(msg); });
  main.replaceChildren(h("div.head", h("h1", "Settings")), h("div.cols",
    h("form.panel.stack", { onsubmit: act(async () => { S = await put("/settings", { share_code: code.value }); await check(); }) }, h("h2", "ShopTracker"), h("p", "The share code of the list your shopping goes to. Capital letters matter."), field("Share code", code), status, h("div", h("button.btn.main", "Save code"))),
    h("form.panel.stack", { onsubmit: save(() => ({ servings: n, week_start: +ws.value, meals: [...set] }), "Settings saved") }, h("h2", "Menu plan"), h("div.row", h("span", "People to cook for"), stepper(n, (x) => (n = x), "people")), field("Week starts on", ws), h("div", h("p", { style: "font-weight:600;font-size:.92rem" }, "Meals to show"), checks), h("div", h("button.btn.main", "Save"))),
    h("form.panel.stack", { onsubmit: save(() => ({ staples: staples.value.split("\n") }), "Staples saved") }, h("h2", "Always in the kitchen"), h("p", "These are set aside on new shopping lists. One per line."), staples, h("div", h("button.btn.main", "Save staples")))));
  check();
}

// ---------- routing ----------
async function route() {
  clearTimeout(poll);
  document.querySelectorAll("dialog").forEach((d) => d.close());
  const hash = location.hash || "#/recipes";
  const clip = hash.match(/^#\/clip=(.+)$/s);
  const [page, id] = hash.replace(/^#\//, "").split("/");
  for (const a of $("#nav").children) a.getAttribute("href") === `#/${({ recipe: "recipes", edit: "recipes" })[page] || (clip ? "add" : page)}` ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current");
  try {
    if (clip) {
      let x;
      try { x = JSON.parse(decodeURIComponent(clip[1])); } catch { throw new Error("That recipe didn't come through. Try the bookmark again."); }
      history.replaceState(null, "", "#/add");
      main.replaceChildren(h("p.soft", "Reading the recipe…"));
      return await draftView(await post("/preview", { url: x.url, data: x.data }));
    }
    if (page === "recipe") { await recipeView(+id); scrollTo(0, 0); }
    else if (page === "edit") await editView(+id);
    else await ({ plan: planView, shop: () => shopView(id), pantry: () => pantryView(id), books: booksView, add: addView, settings: settingsView }[page] || recipesView)();
  } catch (e) {
    main.replaceChildren(h("div.empty", h("h2", "That didn't load"), h("p", e.message), h("button.btn.main", { onclick: route }, "Try again")));
  }
}
addEventListener("hashchange", route);
get("/settings").then((s) => (S = s)).catch(() => {}).finally(route);
