"use strict";
// Single-page UI for users, technicians and admins. No inline handlers (CSP): everything is delegated.

const $ = (s, el = document) => el.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const when = (t) => (t ? new Date(t * 1000).toLocaleString() : "");
const ago = (t) => { if (!t) return ""; const s = Date.now() / 1000 - t; if (s < 60) return "just now"; if (s < 3600) return Math.floor(s / 60) + " min ago"; if (s < 86400) return Math.floor(s / 3600) + " h ago"; return Math.floor(s / 86400) + " d ago"; };
const badge = (v, cls = "s") => `<span class="badge ${cls}-${esc(v)}">${esc(String(v).replace(/_/g, " "))}</span>`;

let ME = null, META = null, pollTimer = null;
// Sponsor card (free edition only, staff only). The server inlines images, so the browser never contacts sponsors.
async function sponsorCard(slot) {
  if (!ME || ME.edition.features.includes("no_ads")) return "";
  try {
    const { card } = await api("/api/sponsor?slot=" + slot); if (!card) return "";
    return `<div class="card sponsor"><div class="row"><span class="muted" style="font-size:11px;text-transform:uppercase;letter-spacing:.05em">Sponsored${card.sponsor ? " · " + esc(card.sponsor) : ""}</span><span class="grow"></span>${can("settings.manage") ? '<a href="#licence" class="muted" style="font-size:11px">Remove ads</a>' : ""}</div>
      <a href="${esc(card.url)}" target="_blank" rel="sponsored noopener noreferrer" class="row" style="text-decoration:none;color:inherit;align-items:flex-start;margin-top:6px">${card.image ? `<img src="${esc(card.image)}" alt="" style="width:56px;height:56px;object-fit:contain;border-radius:6px">` : ""}<span><b>${esc(card.title)}</b><br><span class="muted">${esc(card.text)}</span></span></a></div>`;
  } catch { return ""; }
}
const actions = {};   // data-act handlers

async function api(path, opts = {}) {
  const o = { method: opts.method || (opts.body ? "POST" : "GET"), headers: {}, credentials: "same-origin" };
  if (opts.body !== undefined) { o.headers["Content-Type"] = "application/json"; o.body = JSON.stringify(opts.body); }
  const r = await fetch(path, o);
  if (r.status === 401 && !path.endsWith("/login")) { showLogin(); throw new Error("Not signed in"); }
  const data = r.headers.get("content-type")?.includes("json") ? await r.json() : await r.text();
  if (!r.ok) throw new Error((data.detail || data || r.statusText) + (r.status === 402 && can("settings.manage") ? " (see Licence)" : ""));
  return data;
}
const formData = (form) => Object.fromEntries(new FormData(form).entries());
function toast(msg, bad) { const d = document.createElement("div"); d.className = "card"; d.style.cssText = `position:fixed;bottom:16px;right:16px;z-index:30;border-color:${bad ? "var(--bad)" : "var(--ok)"}`; d.textContent = msg; document.body.appendChild(d); setTimeout(() => d.remove(), 4000); }
const fail = (e) => toast(e.message || String(e), true);

function modal(html, onSubmit) {
  $("#modalBody").innerHTML = html; $("#modal").classList.remove("hidden");
  const f = $("#modalBody form");
  if (f && onSubmit) f.addEventListener("submit", async (ev) => { ev.preventDefault(); try { await onSubmit(formData(f), f); closeModal(); } catch (e) { const er = $(".err", f); if (er) er.textContent = e.message; else fail(e); } });
}
function closeModal() { $("#modal").classList.add("hidden"); $("#modalBody").innerHTML = ""; }
$("#modal").addEventListener("click", (e) => { if (e.target.id === "modal" || e.target.dataset.close !== undefined) closeModal(); });

// ------------------------------------------------------------------ auth screens
function showLogin() {
  ["app", "pwchange"].forEach((i) => $("#" + i).classList.add("hidden")); $("#login").classList.remove("hidden");
  const m = location.hash.match(/sso_error=([^&]*)/);
  if (m) { $("#loginErr").textContent = decodeURIComponent(m[1].replace(/\+/g, " ")); history.replaceState(null, "", "/"); }
  fetch("/api/sso/config").then((r) => r.json()).then((c) => {
    let b = $("#ssoBtn");
    if (c.oidc && !b) { b = document.createElement("a"); b.id = "ssoBtn"; b.href = "/api/sso/oidc/start"; b.innerHTML = `<button type="button" style="width:100%">Sign in with ${esc(c.oidc_name)}</button>`; $("#loginForm").insertBefore(b, $("#loginErr")); }
  }).catch(() => {});
}
$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault(); $("#loginErr").textContent = "";
  try { await api("/api/login", { body: formData(e.target) }); e.target.reset(); boot(); } catch (err) { $("#loginErr").textContent = err.message; }
});
$("#pwForm").addEventListener("submit", async (e) => {
  e.preventDefault(); const d = formData(e.target); $("#pwErr").textContent = "";
  if (d.new !== d.new2) { $("#pwErr").textContent = "The new passwords do not match."; return; }
  try { await api("/api/me/password", { body: { current: d.current, new: d.new } }); e.target.reset(); toast("Password changed"); boot(); } catch (err) { $("#pwErr").textContent = err.message; }
});
$("#logoutBtn").addEventListener("click", async () => { await api("/api/logout", { body: {} }).catch(() => {}); ME = null; showLogin(); });
$("#pwBtn").addEventListener("click", () => { $("#app").classList.add("hidden"); $("#pwchange").classList.remove("hidden"); });

async function boot() {
  try { ME = await api("/api/me"); } catch { return showLogin(); }
  $("#login").classList.add("hidden");
  if (ME.must_change) { $("#pwchange").classList.remove("hidden"); $("#app").classList.add("hidden"); return; }
  $("#pwchange").classList.add("hidden"); $("#app").classList.remove("hidden");
  META = await api("/api/meta");
  $("#orgName").textContent = ME.org || "AI Helpdesk";
  $("#whoami").textContent = `${ME.full_name || ME.username} (${ME.role_label})`;
  if (!$("#edBadge")) { const e = document.createElement("a"); e.id = "edBadge"; $(".brand").after(e); }
  const ed = ME.edition;
  $("#edBadge").innerHTML = ed.name === "free" ? '<span class="badge">Free edition</span>' : `<span class="badge r-read_only">${esc(ed.name)}${ed.status === "grace" ? " · renew soon" : ""}</span>`;
  $("#edBadge").href = can("settings.manage") ? "#licence" : "#";
  renderAvail();
  if (!location.hash) location.hash = isStaff() ? "#dash" : "#tickets";
  route();
}

// ------------------------------------------------------------------ navigation
// Menus follow the permissions of the signed-in person's role (see Staff & roles).
const can = (p) => !!ME && ME.perms.includes(p);
const isStaff = () => can("ticket.view_all") || can("ticket.view_team");
const NAV = [
  ["dash", "Dashboard", isStaff], ["tickets", "Tickets", () => true], ["new", "New request", () => true],
  ["approvals", "Approvals", () => can("action.approve")], ["tools", "Tools", () => can("tools.use")],
  ["monitoring", "Monitoring", () => can("monitoring.view")], ["hosts", "Systems", () => can("hosts.manage")],
  ["creds", "Credentials", () => can("credentials.manage")], ["staff", "Staff & roles", () => can("staff.manage")],
  ["fixes", "Fix templates", () => can("settings.manage") || can("action.approve")],
  ["settings", "Settings", () => can("settings.manage")], ["licence", "Licence", () => can("settings.manage")],
  ["audit", "Audit log", () => can("audit.view")],
];
function renderNav(cur) {
  $("#nav").innerHTML = NAV.filter(([, , ok]) => ok())
    .map(([k, label]) => `<a href="#${k}" class="${cur === k ? "active" : ""}">${label}${k === "approvals" ? ' <span class="badge" id="apprCount"></span>' : ""}</a>`).join("");
  if (can("action.approve")) api("/api/actions?status=proposed").then((a) => { const b = $("#apprCount"); if (b) { b.textContent = a.length || ""; b.classList.toggle("hidden", !a.length); } }).catch(() => {});
}
function renderAvail() {
  const el = $("#availBtn");
  if (!el) { const b = document.createElement("button"); b.id = "availBtn"; b.className = "link"; b.dataset.act = "toggleAvail"; $(".who").prepend(b); return renderAvail(); }
  el.classList.toggle("hidden", !can("ticket.update"));
  el.innerHTML = ME.available ? '<span class="badge r-read_only">● available</span>' : '<span class="badge">○ away</span>';
  el.title = "Available people can be given tickets automatically. Click to change.";
}
actions.toggleAvail = async () => { await api("/api/me/availability", { method: "PUT", body: { available: !ME.available } }); ME.available = ME.available ? 0 : 1; renderAvail(); };
window.addEventListener("hashchange", route);
async function route() {
  clearInterval(pollTimer);
  const [name, arg] = location.hash.slice(1).split("/");
  renderNav(name === "t" ? "tickets" : name);
  const view = $("#view");
  const fn = VIEWS[name] || VIEWS.tickets;
  try { await fn(view, arg); } catch (e) { view.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}

// delegated clicks: <button data-act="name" data-id="..">
document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-act]"); if (!el) return;
  const fn = actions[el.dataset.act]; if (!fn) return;
  e.preventDefault();
  try { el.disabled = true; await fn(el.dataset, el); } catch (err) { fail(err); } finally { el.disabled = false; }
});
document.addEventListener("click", (e) => { const tr = e.target.closest("tr[data-href]"); if (tr && !e.target.closest("button,a")) location.hash = tr.dataset.href; });

// ------------------------------------------------------------------ views
const VIEWS = {};

VIEWS.dash = async (v) => {
  const [s, tickets, appr, teams, staff] = await Promise.all([api("/api/status"), api("/api/tickets?status=open"),
    can("action.approve") || can("action.diagnose") ? api("/api/actions?status=proposed") : [], api("/api/teams"), can("ticket.update") ? api("/api/staff") : []]);
  v.innerHTML = `
  <div class="tiles">
    <div class="card tile"><div class="muted">AI engine</div><div class="n" style="color:${s.ai.ok ? "var(--ok)" : "var(--bad)"}">${s.ai.ok ? "Online" : "Offline"}</div><div class="muted">${esc(s.model)}${s.ai.ok && !s.ai.model_present ? ' <b style="color:var(--bad)">model not pulled</b>' : ""}</div></div>
    <div class="card tile"><div class="muted">Open tickets</div><div class="n">${s.open}</div><div class="muted">${s.unassigned} unassigned</div></div>
    <div class="card tile"><div class="muted">Waiting for approval</div><div class="n" style="color:${s.awaiting_approval ? "var(--bad)" : "inherit"}">${s.awaiting_approval}</div></div>
    <div class="card tile"><div class="muted">Managed systems</div><div class="n">${s.hosts}</div><div class="muted">${s.hosts_without_creds} without credentials</div></div>
    <div class="card tile"><div class="muted">Monitoring links</div><div class="n">${s.integrations}</div></div>
  </div>
  ${s.ai.ok ? "" : `<p class="help">Cannot reach Ollama: ${esc(s.ai.detail)}. Check the URL in Settings and that Ollama listens on the network (OLLAMA_HOST=0.0.0.0).</p>`}
  <div class="grid2">
    <div class="card"><h3>Open tickets</h3>${ticketTable(tickets)}</div>
    <div class="stack">
    ${await sponsorCard("dash")}
    <div class="card"><h3>Team workload</h3>${teams.length ? `<table><tr><th>Team</th><th>Open</th><th>Unassigned</th><th>Available</th></tr>${teams.map((t) => `<tr><td>${esc(t.name)}</td><td>${t.open_n}</td><td>${t.unassigned_n ? `<b style="color:var(--warn)">${t.unassigned_n}</b>` : 0}</td><td>${t.members.filter((m) => m.available).length}/${t.members.length}</td></tr>`).join("")}</table>` : `<p class="muted">No teams yet.${can("staff.manage") ? ' Set them up under <a href="#staff">Staff &amp; roles</a>.' : ""}</p>`}
      ${staff.length ? `<h3 style="margin-top:12px">People</h3><table><tr><th>Name</th><th>Role</th><th>Open</th><th></th></tr>${staff.map((p) => `<tr><td>${esc(p.full_name || p.username)}</td><td class="muted">${esc(p.role_label)}</td><td>${p.open_n}</td><td>${p.available ? '<span class="badge r-read_only">available</span>' : '<span class="badge">away</span>'}</td></tr>`).join("")}</table>` : ""}</div>
    <div class="card"><h3>Waiting for approval</h3>${appr.length ? appr.slice(0, 8).map((a) => `<div class="action"><a href="#t/${a.ticket_id}">#${a.ticket_id} ${esc(a.ticket_title)}</a><br>${badge(a.risk, "r")} on <b>${esc(a.host_name)}</b><pre>${esc(a.command)}</pre></div>`).join("") : '<p class="muted">Nothing waiting.</p>'}</div>
  </div></div>`;
  pollTimer = setInterval(() => location.hash === "#dash" && VIEWS.dash(v), 15000);
};

function ticketTable(rows) {
  if (!rows.length) return '<p class="muted">No tickets.</p>';
  const staff = isStaff();
  return `<table><tr><th>#</th><th>Title</th><th>Status</th>${staff ? "<th>From</th><th>System</th><th>Team</th><th>Assigned</th>" : ""}<th>Updated</th></tr>
  ${rows.map((t) => `<tr class="click" data-href="t/${t.id}"><td>${t.id}</td><td>${esc(t.title)} ${t.priority !== "normal" ? badge(t.priority, "p") : ""} ${t.ai_busy ? '<span class="spinner" title="AI working"></span>' : ""}</td>
    <td>${badge(t.status)}${t.pending ? ` <span class="badge s-proposed">${t.pending} to approve</span>` : ""}</td>${staff ? `<td>${esc(t.username || t.source)}</td><td>${esc(t.host_name || "")}</td><td>${esc(t.team_name || "")}</td><td>${t.assignee ? esc(t.assignee) : '<span class="muted">-</span>'}</td>` : ""}<td title="${when(t.updated)}">${ago(t.updated)}</td></tr>`).join("")}</table>`;
}

VIEWS.tickets = async (v) => {
  const filter = sessionStorage.getItem("tf") || "open";
  const scope = isStaff() ? sessionStorage.getItem("ts") || "" : "";
  const url = () => `/api/tickets?status=${filter === "all" ? "" : filter}&scope=${scope}`;
  const rows = await api(url());
  v.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow">${isStaff() ? "Tickets" : "My requests"}</h2>
    ${isStaff() ? `<select id="tsc">${[["", "Everything I can see"], ["mine", "Assigned to me"], ["teams", "My teams"], ["unassigned", "Unassigned"]].map(([k, l]) => `<option value="${k}" ${k === scope ? "selected" : ""}>${l}</option>`).join("")}</select>` : ""}
    <select id="tf">${["open", "all", "awaiting_approval", "awaiting_user", "resolved", "closed"].map((s) => `<option ${s === filter ? "selected" : ""} value="${s}">${s.replace(/_/g, " ")}</option>`).join("")}</select>
    <a href="#new"><button class="primary">New request</button></a></div><div class="card">${ticketTable(rows)}</div><div style="margin-top:12px;max-width:520px">${await sponsorCard("tickets")}</div>`;
  $("#tf").addEventListener("change", (e) => { sessionStorage.setItem("tf", e.target.value); VIEWS.tickets(v); });
  $("#tsc")?.addEventListener("change", (e) => { sessionStorage.setItem("ts", e.target.value); VIEWS.tickets(v); });
  pollTimer = setInterval(() => location.hash === "#tickets" && api(url()).then((r) => { const c = $("#view .card"); if (c) c.innerHTML = ticketTable(r); }), 10000);
};

VIEWS.new = async (v) => {
  const hosts = await api("/api/hosts");
  v.innerHTML = `<form class="card stack" id="newT" style="max-width:760px">
    <h2>Describe your problem</h2>
    <p class="muted">The AI assistant reads your request right away, may ask you a few questions, and works with the IT team on a fix.</p>
    <label>Short summary <input name="title" required maxlength="200" placeholder="e.g. Can't connect to the VPN since this morning"></label>
    <label>What is happening? <textarea name="description" required rows="7" placeholder="What were you doing, what did you expect, what happened instead? Paste any error message exactly."></textarea></label>
    <div class="row">
      <label class="grow">Affected computer / server (if known)<select name="host_id"><option value="">Not sure</option>${hosts.map((h) => `<option value="${h.id}">${esc(h.name)}</option>`).join("")}</select></label>
      <label>Urgency<select name="priority"><option value="low">Low</option><option value="normal" selected>Normal</option><option value="high">High - I can't work</option><option value="critical">Critical - many people affected</option></select></label>
    </div>
    <div><button class="primary" type="submit">Submit request</button></div><p class="err"></p></form>`;
  $("#newT").addEventListener("submit", async (e) => {
    e.preventDefault(); const d = formData(e.target); d.host_id = d.host_id ? Number(d.host_id) : null;
    try { const r = await api("/api/tickets", { body: d }); location.hash = "#t/" + r.id; } catch (err) { $(".err", e.target).textContent = err.message; }
  });
};

// ---------- ticket detail
VIEWS.t = async (v, id) => {
  const staff = isStaff();
  const [hosts, teams, people] = staff ? await Promise.all([api("/api/hosts"), api("/api/teams"), can("ticket.update") ? api("/api/staff") : []]) : [[], [], []];
  const ctx = { hosts, teams, people };
  v.innerHTML = `<div id="tHead"></div><div class="${staff ? "grid2" : ""}"><div class="card stack"><div class="chat" id="chat"></div>
    <form id="reply" class="stack"><textarea name="content" rows="3" placeholder="${staff ? "Reply to the user, or add an internal note" : "Reply or answer the assistant's questions"}" required></textarea>
    <div class="row">${can("ticket.update") ? '<label class="inline"><input type="checkbox" name="internal"> Internal note (user can\'t see)</label><label class="inline"><input type="checkbox" name="ask_ai" checked> Ask AI to continue</label>' : ""}<span class="grow"></span><button class="primary">Send</button></div></form></div>
    ${staff ? '<div class="stack" id="side"></div>' : ""}</div>`;
  let lastSig = "";
  const load = async () => {
    const d = await api("/api/tickets/" + id);
    const t = d.ticket;
    const sig = JSON.stringify([t.status, t.ai_busy, t.team_id, t.assignee_id, t.category, t.priority, d.messages.length, (d.actions || []).map((a) => a.status)]);
    if (sig === lastSig) return; lastSig = sig;
    renderTicketHead(d, staff, ctx); renderChat(d, staff); if (staff) renderSide(d, hosts);
  };
  await load();
  pollTimer = setInterval(() => location.hash.startsWith("#t/") && load().catch(() => {}), 3000);
  $("#reply").addEventListener("submit", async (e) => {
    e.preventDefault(); const f = e.target;
    const body = { content: f.content.value, internal: !!f.internal?.checked, ask_ai: f.ask_ai ? f.ask_ai.checked : true };
    try { await api(`/api/tickets/${id}/messages`, { body }); f.content.value = ""; lastSig = ""; await load(); } catch (err) { fail(err); }
  });
};

function renderTicketHead(d, staff, { hosts, teams, people }) {
  const t = d.ticket;
  const upd = can("ticket.update"), asg = can("ticket.assign");
  const sel = (id, opts, cur, enabled = true) => `<select id="${id}" ${enabled ? "" : "disabled"}>${opts.map(([v, l]) => `<option value="${v}" ${String(v) === String(cur ?? "") ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
  const assignee = people.find((p) => p.id === t.assignee_id);
  const team = teams.find((x) => x.id === t.team_id);
  const req = d.requester;
  $("#tHead").innerHTML = `<div class="row" style="margin-bottom:10px;align-items:flex-start"><div class="grow"><h2>#${t.id} ${esc(t.title)}</h2>
    <div class="row muted">${badge(t.status)} ${badge(t.priority, "p")} ${t.category ? badge(META.categories[t.category] || t.category, "k") : ""} <span>opened ${when(t.created)}</span> ${t.source !== "portal" ? `<span>via ${esc(t.source)}</span>` : ""}
    ${req ? `<span>by ${esc(req.full_name || req.username)}${req.phone ? " · " + esc(req.phone) : ""}</span>` : ""}
    ${t.ai_busy ? '<span><span class="spinner"></span> AI assistant is working…</span>' : ""}</div>
    ${staff && t.summary ? `<div class="muted" style="margin-top:4px"><b>AI summary:</b> ${esc(t.summary)}</div>` : ""}</div>
    ${staff ? `<div class="stack" style="gap:6px;min-width:330px">
      <div class="row">${sel("tStatus", ["new", "triage", "awaiting_user", "awaiting_approval", "in_progress", "resolved", "closed"].map((x) => [x, x.replace(/_/g, " ")]), t.status, upd)}
        ${sel("tPrio", ["low", "normal", "high", "critical"].map((x) => [x, x]), t.priority, upd)}
        ${sel("tCat", [["", "No category"], ...Object.entries(META.categories)], t.category, upd)}</div>
      <div class="row">${sel("tTeam", [["0", "No team"], ...teams.map((x) => [x.id, x.name])], t.team_id || 0, asg)}
        ${asg ? sel("tAssignee", [["0", "Unassigned"], ...people.filter((p) => !t.team_id || p.team_ids.includes(t.team_id) || p.id === t.assignee_id).map((p) => [p.id, (p.full_name || p.username) + (p.available ? "" : " (away)") + ` · ${p.open_n} open`]),
          ...(t.team_id ? [["", "── other teams ──"], ...people.filter((p) => !p.team_ids.includes(t.team_id) && p.id !== t.assignee_id).map((p) => [p.id, p.full_name || p.username])] : [])], t.assignee_id || 0)
          : `<span class="muted">${assignee ? "Assigned to " + esc(assignee.full_name || assignee.username) : "Unassigned"}</span>`}
        ${upd && t.assignee_id !== ME.id && (!t.assignee_id || asg) ? `<button data-act="takeIt" data-id="${t.id}">Take it</button>` : ""}</div>
      <div class="row">${sel("tHost", [["0", "No system"], ...hosts.map((h) => [h.id, h.name])], t.host_id || 0, upd)}
        ${upd ? `<button data-act="rerun" data-id="${t.id}">Ask AI again</button>` : ""}${can("kb.write") ? `<button data-act="kb" data-id="${t.id}">KB article</button>` : ""}</div></div>`
      : (t.status !== "closed" ? `<button data-act="closeMine" data-id="${t.id}">My issue is fixed - close</button>` : "")}</div>`;
  if (!staff) return;
  const patch = (body, msg) => api("/api/tickets/" + t.id, { method: "PATCH", body }).then(() => toast(msg)).catch((e) => { fail(e); route(); });
  $("#tStatus").addEventListener("change", (e) => patch({ status: e.target.value }, "Status updated"));
  $("#tPrio").addEventListener("change", (e) => patch({ priority: e.target.value }, "Priority updated"));
  $("#tCat").addEventListener("change", (e) => patch({ category: e.target.value }, "Category updated"));
  $("#tHost").addEventListener("change", (e) => patch({ host_id: Number(e.target.value) }, "System set"));
  $("#tTeam").addEventListener("change", (e) => patch({ team_id: Number(e.target.value) }, "Team set"));
  $("#tAssignee")?.addEventListener("change", (e) => { if (e.target.value !== "") patch({ assignee_id: Number(e.target.value) }, "Assigned"); });
}
actions.takeIt = async ({ id }) => { await api("/api/tickets/" + id, { method: "PATCH", body: { assignee_id: ME.id } }); toast("It's yours"); route(); };

function renderChat(d, staff) {
  const chat = $("#chat"); const atBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 60;
  const first = `<div class="msg user"><div class="meta">${esc(d.ticket.source === "portal" ? "Request" : d.ticket.source)} · ${when(d.ticket.created)}</div><div class="body">${esc(d.ticket.description)}</div></div>`;
  chat.innerHTML = first + d.messages.map((m) => {
    const long = m.content.length > 600 && (m.role === "tool" || m.role === "system");
    const who = { ai: "AI assistant", tool: "Tool result", system: "System" }[m.role] || m.author || m.role;
    return `<div class="msg ${esc(m.role)} ${m.internal ? "internal" : ""} ${long ? "collapsed" : ""}"><div class="meta">${esc(who)}${m.internal ? " · internal" : ""} · ${when(m.created)} ${long ? '<button class="link" data-act="expand">show all</button>' : ""}</div><div class="body">${esc(m.content)}</div></div>`;
  }).join("");
  if (atBottom || chat.dataset.init !== "1") chat.scrollTop = chat.scrollHeight; chat.dataset.init = "1";
}
actions.expand = (_, el) => { el.closest(".msg").classList.toggle("collapsed"); };

function actionCard(a) {
  const pending = a.status === "proposed";
  return `<div class="action"><div class="row"><b>#${a.id}</b> ${badge(a.kind.replace("_", " "), "k")} ${badge(a.risk, "r")} ${badge(a.status)} <span class="grow"></span><span class="muted">${esc(a.host_name || "helpdesk server")}</span></div>
    ${a.reason ? `<div class="muted" style="margin:4px 0">${esc(a.reason)}</div>` : ""}
    ${pending && a.kind === "command" && can("action.approve") ? `<textarea id="cmd${a.id}">${esc(a.command)}</textarea>` : `<pre>${esc(a.command)}</pre>`}
    ${pending && can("action.approve") ? `<div class="row"><input id="note${a.id}" class="grow" placeholder="note (optional)"><button class="ok" data-act="approve" data-id="${a.id}">Approve &amp; run</button><button class="danger" data-act="reject" data-id="${a.id}">Reject</button></div>` : ""}
    ${pending && !can("action.approve") ? '<div class="muted">Waiting for someone whose role can approve changes.</div>' : ""}
    ${a.output ? `<details><summary>Output ${a.finished ? "· " + when(a.finished) : ""} ${a.approved_by ? "· by " + esc(a.approved_by) : ""}</summary><pre>${esc(a.output.slice(-8000))}</pre></details>` : ""}
    ${a.artifact ? `<a href="/api/actions/${a.id}/artifact">Download collected logs</a>` : ""}${a.status === "running" ? '<span class="spinner"></span> running…' : ""}</div>`;
}
actions.approve = async ({ id }) => {
  const cmd = $("#cmd" + id); const note = $("#note" + id);
  if (!confirm("Run this on the target system now?\n\n" + (cmd ? cmd.value : ""))) return;
  await api(`/api/actions/${id}/approve`, { body: { command: cmd ? cmd.value : null, note: note ? note.value : "" } });
  toast("Approved - running"); route();
};
actions.reject = async ({ id }) => {
  const note = $("#note" + id)?.value || prompt("Why? (the AI will try another approach)") || "";
  await api(`/api/actions/${id}/reject`, { body: { note } }); toast("Rejected"); route();
};
actions.rerun = async ({ id }) => { await api(`/api/tickets/${id}/rerun`, { body: {} }); toast("AI asked to look again"); };
actions.closeMine = async ({ id }) => { await api("/api/tickets/" + id, { method: "PATCH", body: { status: "closed" } }); toast("Closed - thanks!"); route(); };
actions.kb = async ({ id }) => {
  modal('<h3>Knowledge-base article</h3><p><span class="spinner"></span> Writing…</p>');
  try { const r = await api(`/api/tickets/${id}/kb`, { body: {} }); $("#modalBody").innerHTML = `<h3>Knowledge-base article</h3><pre style="max-height:60vh">${esc(r.markdown)}</pre><button data-close>Close</button>`; }
  catch (e) { $("#modalBody").innerHTML = `<p class="err">${esc(e.message)}</p><button data-close>Close</button>`; }
};

function renderSide(d, hosts) {
  const t = d.ticket;
  const opts = hosts.map((h) => `<option value="${h.id}" ${h.id === t.host_id ? "selected" : ""}>${esc(h.name)} (${esc(h.kind)})</option>`).join("");
  $("#side").innerHTML = `
  <div class="card"><h3>Actions</h3>${d.actions.length ? d.actions.slice().reverse().map(actionCard).join("") : '<p class="muted">None yet.</p>'}</div>
  ${can("action.diagnose") || can("action.approve") ? `<div class="card stack"><h3>Run something</h3>
    <form id="manual" class="stack"><div class="row"><select name="kind"><option value="command">Command</option><option value="collect_logs">Collect logs</option><option value="test">Network test</option></select>
      <select name="host_id" class="grow">${opts}</select></div>
      <div class="row hidden" id="testRow"><select name="test">${Object.entries(META.tests).map(([k, d]) => `<option value="${k}" title="${esc(d)}">${k}</option>`).join("")}</select><input name="target" class="grow" placeholder="host / IP / URL"><input name="port" type="number" placeholder="port" style="width:90px"></div>
      <textarea name="command" rows="2" placeholder="Command (runs as the assigned service account; you are approving it by clicking Run)"></textarea>
      <div><button class="primary">Run</button></div>${can("action.approve") ? "" : '<p class="muted">Your role runs read-only diagnostics directly; anything else is sent for approval.</p>'}</form></div>` : ""}
  ${d.monitor_links.length ? `<div class="card"><h3>Monitoring</h3>${d.monitor_links.map((l) => `<div><a href="${esc(l.url)}" target="_blank" rel="noopener">Open in ${esc(l.name)} ↗</a></div>`).join("")}</div>` : ""}`;
  const f = $("#manual");
  if (!f) return;
  f.kind.addEventListener("change", () => { const k = f.kind.value; $("#testRow").classList.toggle("hidden", k !== "test"); f.command.classList.toggle("hidden", k !== "command"); f.host_id.classList.toggle("hidden", k === "test"); });
  f.addEventListener("submit", async (e) => {
    e.preventDefault(); const b = formData(f); b.host_id = b.host_id ? Number(b.host_id) : null; b.port = b.port ? Number(b.port) : null;
    if (b.kind === "command" && !confirm("Run on the selected system now?\n\n" + b.command)) return;
    try { const r = await api(`/api/tickets/${t.id}/actions`, { body: b }); toast(r.queued ? "Sent for approval" : "Started"); f.command.value = ""; } catch (err) { fail(err); }
  });
}

// ---------- approvals queue
VIEWS.approvals = async (v) => {
  const rows = await api("/api/actions?status=proposed");
  v.innerHTML = `<h2>Waiting for approval</h2><p class="help">The AI proposes; a technician decides. Read-only diagnostics run automatically (if enabled in Settings); anything that could change a system is held here. You can edit a command before approving.</p>
   ${rows.length ? rows.map((a) => `<div class="card" style="margin-bottom:10px"><a href="#t/${a.ticket_id}">Ticket #${a.ticket_id}: ${esc(a.ticket_title)}</a>${actionCard(a)}</div>`).join("") : '<p class="muted">Nothing waiting.</p>'}`;
};

// ---------- tools
VIEWS.tools = async (v) => {
  v.innerHTML = `<div class="grid2"><div class="card stack"><h3>Search the internet for known fixes</h3>
     <form id="ws" class="row"><input name="query" class="grow" placeholder="e.g. Event ID 1129 group policy processing failed" required><button class="primary">Search</button></form><div id="wsOut"></div></div>
   <div class="card stack"><h3>Network test from the helpdesk server</h3>
     <form id="nt" class="row"><select name="test">${Object.entries(META.tests).map(([k, d]) => `<option value="${k}">${k} - ${esc(d)}</option>`).join("")}</select><input name="target" class="grow" placeholder="host / IP / URL" required><input name="port" type="number" placeholder="port" style="width:90px"><button class="primary">Run</button></form><pre id="ntOut" class="hidden"></pre></div></div>`;
  $("#ws").addEventListener("submit", async (e) => {
    e.preventDefault(); $("#wsOut").innerHTML = '<span class="spinner"></span>';
    try { const r = await api("/api/search", { body: formData(e.target) });
      $("#wsOut").innerHTML = (r.note ? `<p class="muted">${esc(r.note)}</p>` : "") + `<p class="muted">Searched: ${esc(r.query)}</p>` + r.results.map((x) => `<div style="margin-bottom:10px"><a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">${esc(x.title)}</a><div class="muted">${esc(x.snippet)}</div></div>`).join("");
    } catch (err) { $("#wsOut").innerHTML = `<p class="err">${esc(err.message)}</p>`; }
  });
  $("#nt").addEventListener("submit", async (e) => {
    e.preventDefault(); const b = formData(e.target); b.port = b.port ? Number(b.port) : null; const o = $("#ntOut"); o.classList.remove("hidden"); o.textContent = "running…";
    try { const r = await api("/api/tests", { body: b }); o.textContent = `exit ${r.rc}\n${r.output}`; } catch (err) { o.textContent = err.message; }
  });
};

// ---------- monitoring
VIEWS.monitoring = async (v) => {
  const rows = await api("/api/integrations"); const isAdmin = can("monitoring.manage");
  v.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow">Monitoring systems</h2>${isAdmin ? '<button class="primary" data-act="integEdit">Link a monitoring system</button>' : ""}</div>
  <p class="help">Linked systems give the AI live alerts and metrics while it works a ticket, put "Open in…" links on every ticket, and can open tickets automatically from alerts via the webhook URL.</p>
  <div class="card"><table><tr><th>Name</th><th>Type</th><th>URL</th><th>Status</th>${isAdmin ? "<th>Alert webhook (POST)</th>" : ""}<th></th></tr>
  ${rows.map((i) => `<tr><td><a href="${esc(i.link)}" target="_blank" rel="noopener">${esc(i.name)} ↗</a></td><td>${esc(META.monitor_kinds[i.kind] || i.kind)}</td><td>${esc(i.base_url)}</td><td>${i.enabled ? badge("enabled", "r-read_only") : badge("disabled")}</td>
    ${isAdmin ? `<td><code style="font-size:11px">${esc(location.origin + i.webhook_path)}</code>${i.webhook_local ? `<div class="muted" style="font-size:11px">same server: <code>${esc(i.webhook_local)}</code></div>` : ""}</td>` : ""}<td class="row"><button data-act="integTest" data-id="${i.id}">Test</button>${isAdmin ? `<button data-act="integEdit" data-id="${i.id}">Edit</button><button class="danger" data-act="integDel" data-id="${i.id}">Delete</button>` : ""}</td></tr>`).join("") || '<tr><td colspan="6" class="muted">None linked yet.</td></tr>'}</table></div>`;
  VIEWS._integ = rows;
};
actions.integTest = async ({ id }) => { modal('<p><span class="spinner"></span> Testing…</p>'); const r = await api(`/api/integrations/${id}/test`, { body: {} }); $("#modalBody").innerHTML = `<h3>${r.ok ? "Connected" : "Failed"}</h3><pre>${esc(r.output)}</pre><button data-close>Close</button>`; };
actions.integDel = async ({ id }) => { if (confirm("Remove this monitoring link?")) { await api("/api/integrations/" + id, { method: "DELETE" }); route(); } };
actions.integEdit = async ({ id }) => {
  const i = (VIEWS._integ || []).find((x) => String(x.id) === id) || { kind: "zabbix", verify_tls: 1, enabled: 1 };
  const creds = await api("/api/credentials").catch(() => []);
  modal(`<form class="stack"><h3>${id ? "Edit" : "Link"} monitoring system</h3><div class="formgrid">
    <label>Name<input name="name" value="${esc(i.name)}" required placeholder="zabbix"></label>
    <label>Type<select name="kind">${Object.entries(META.monitor_kinds).map(([k, d]) => `<option value="${k}" ${k === i.kind ? "selected" : ""}>${esc(d)}</option>`).join("")}</select></label>
    <label>Base URL<input name="base_url" value="${esc(i.base_url)}" required placeholder="https://zabbix.example.local"></label>
    <label>API token ${i.has_token ? "(leave blank to keep)" : ""}<input name="token" type="password" autocomplete="off"></label>
    <label>…or use stored credential<select name="credential_id"><option value="">-</option>${creds.map((c) => `<option value="${c.id}" ${c.id === i.credential_id ? "selected" : ""}>${esc(c.name)}</option>`).join("")}</select></label>
    <label>Link template (optional)<input name="link_template" value="${esc(i.link_template)}" placeholder="{base}/hosts?search={host}"></label></div>
    <label class="inline"><input type="checkbox" name="verify_tls" ${i.verify_tls ? "checked" : ""}> Verify TLS certificate</label>
    <label>Trust this self-signed certificate (PEM, optional) ${i.has_ca ? "- one is stored; paste to replace" : ""}<textarea name="ca_pem" rows="3" spellcheck="false" placeholder="-----BEGIN CERTIFICATE-----"></textarea></label>
    <p class="muted">WebMonitor: pick a credential holding a WebMonitor <b>viewer</b> account. Its webhook goes in WebMonitor under Notifications &rarr; Webhook.</p>
    <label class="inline"><input type="checkbox" name="enabled" ${i.enabled ? "checked" : ""}> Enabled</label>
    <p class="muted">Use a read-only API account. The token is encrypted in the vault and never shown again.</p>
    <div class="row"><button class="primary">Save</button><button type="button" data-close>Cancel</button></div><p class="err"></p></form>`,
  async (d, f) => { d.verify_tls = f.verify_tls.checked; d.enabled = f.enabled.checked; d.credential_id = d.credential_id ? Number(d.credential_id) : null;
    await api(id ? "/api/integrations/" + id : "/api/integrations", { method: id ? "PUT" : "POST", body: d }); route(); });
};

// ---------- hosts (systems)
VIEWS.hosts = async (v) => {
  const [rows, creds] = await Promise.all([api("/api/hosts"), api("/api/credentials")]);
  VIEWS._hosts = rows; VIEWS._creds = creds;
  v.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow">Managed systems</h2><button class="primary" data-act="hostEdit">Add system</button></div>
  <p class="help">Only systems listed here can be reached by the AI. Each one uses a credential from the vault. Use <b>Check</b> to confirm the helpdesk can log on.</p>
  <div class="card"><table><tr><th>Name</th><th>Address</th><th>Type</th><th>Credential</th><th>Notes</th><th></th></tr>
  ${rows.map((h) => `<tr><td><b>${esc(h.name)}</b></td><td>${esc(h.address)}${h.port ? ":" + h.port : ""}</td><td>${esc(META.host_kinds[h.kind] || h.kind)}</td><td>${h.credential_name ? esc(h.credential_name) : '<span class="badge s-failed">none</span>'}</td><td class="muted">${esc(h.notes)}</td>
   <td class="row"><button data-act="hostCheck" data-id="${h.id}">Check</button><button data-act="hostEdit" data-id="${h.id}">Edit</button><button class="danger" data-act="hostDel" data-id="${h.id}">Delete</button></td></tr>`).join("") || '<tr><td colspan="6" class="muted">No systems yet.</td></tr>'}</table></div>`;
};
actions.hostCheck = async ({ id }) => { modal('<p><span class="spinner"></span> Connecting…</p>'); const r = await api(`/api/hosts/${id}/check`, { body: {} }); $("#modalBody").innerHTML = `<h3>${r.ok ? "Logged on OK" : "Failed"}</h3><pre>${esc(r.output)}</pre><button data-close>Close</button>`; };
actions.hostDel = async ({ id }) => { if (confirm("Remove this system from management?")) { await api("/api/hosts/" + id, { method: "DELETE" }); route(); } };
actions.hostEdit = async ({ id }) => {
  const h = (VIEWS._hosts || []).find((x) => String(x.id) === id) || { kind: "linux", winrm_transport: "ntlm" };
  modal(`<form class="stack"><h3>${id ? "Edit" : "Add"} system</h3><div class="formgrid">
    <label>Name<input name="name" value="${esc(h.name)}" required placeholder="web01"></label>
    <label>Address (IP / DNS)<input name="address" value="${esc(h.address)}" required placeholder="192.0.2.20"></label>
    <label>Type<select name="kind">${Object.entries(META.host_kinds).map(([k, d]) => `<option value="${k}" ${k === h.kind ? "selected" : ""}>${esc(d)}</option>`).join("")}</select></label>
    <label>Port (blank = default)<input name="port" type="number" value="${esc(h.port)}" placeholder="22 / 5985"></label>
    <label>Credential<select name="credential_id"><option value="">- none -</option>${VIEWS._creds.map((c) => `<option value="${c.id}" ${c.id === h.credential_id ? "selected" : ""}>${esc(c.name)} (${esc(c.username)})</option>`).join("")}</select></label>
    <label>WinRM auth (Windows)<select name="winrm_transport">${["ntlm", "kerberos", "credssp", "basic"].map((t) => `<option ${t === h.winrm_transport ? "selected" : ""}>${t}</option>`).join("")}</select></label></div>
    <label class="inline"><input type="checkbox" name="winrm_https" ${h.winrm_https ? "checked" : ""}> WinRM over HTTPS (5986)</label>
    <label class="inline"><input type="checkbox" name="allow_auto_fix" ${h.allow_auto_fix ? "checked" : ""}> Allow AI auto-fix on this system ${ME.edition.features.includes("auto_fix") ? "" : '<span class="badge">Premium</span>'}</label>
    <label>Notes for the AI (role, services, quirks)<textarea name="notes" rows="2">${esc(h.notes)}</textarea></label>
    <div class="row"><button class="primary">Save</button><button type="button" data-close>Cancel</button></div><p class="err"></p></form>`,
  async (d, f) => { d.port = d.port ? Number(d.port) : null; d.credential_id = d.credential_id ? Number(d.credential_id) : null; d.winrm_https = f.winrm_https.checked; d.allow_auto_fix = f.allow_auto_fix.checked;
    await api(id ? "/api/hosts/" + id : "/api/hosts", { method: id ? "PUT" : "POST", body: d }); route(); });
};

// ---------- credentials
VIEWS.creds = async (v) => {
  const rows = await api("/api/credentials"); VIEWS._creds = rows;
  v.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow">Credential vault</h2><button class="primary" data-act="credEdit">Add credential</button></div>
  <p class="help">Secrets are encrypted at rest (data/vault.key) and are <b>write-only</b>: nobody, including the AI, can read them back through the app. Use dedicated service accounts with only the rights the helpdesk needs - see README for suggested accounts.</p>
  <div class="card"><table><tr><th>Name</th><th>Type</th><th>Username</th><th>Secret</th><th>Used by</th><th>Updated</th><th></th></tr>
  ${rows.map((c) => `<tr><td><b>${esc(c.name)}</b><div class="muted">${esc(c.notes)}</div></td><td>${esc(c.kind)}</td><td>${esc(c.username)}</td><td>${c.has_secret ? "••••••••" : '<span class="badge s-failed">missing</span>'}${c.has_enable ? " + enable/passphrase" : ""}</td><td>${c.used_by} systems</td><td>${when(c.updated)} by ${esc(c.created_by)}</td>
    <td class="row"><button data-act="credEdit" data-id="${c.id}">Edit / rotate</button><button class="danger" data-act="credDel" data-id="${c.id}">Delete</button></td></tr>`).join("") || '<tr><td colspan="7" class="muted">The vault is empty.</td></tr>'}</table></div>`;
};
actions.credDel = async ({ id }) => { if (confirm("Delete this credential? Systems using it will lose access.")) { await api("/api/credentials/" + id, { method: "DELETE" }); route(); } };
actions.credEdit = async ({ id }) => {
  const c = (VIEWS._creds || []).find((x) => String(x.id) === id) || { kind: "password" };
  modal(`<form class="stack" autocomplete="off"><h3>${id ? "Edit / rotate" : "Add"} credential</h3><div class="formgrid">
    <label>Name<input name="name" value="${esc(c.name)}" required placeholder="linux-svc"></label>
    <label>Type<select name="kind">${[["password", "Username + password"], ["ssh_key", "SSH private key"], ["api_token", "API token"]].map(([k, d]) => `<option value="${k}" ${k === c.kind ? "selected" : ""}>${d}</option>`).join("")}</select></label>
    <label>Username<input name="username" value="${esc(c.username)}" placeholder="svc-helpdesk or DOMAIN\\svc-helpdesk"></label></div>
    <label>Password / private key / token ${id ? "(leave blank to keep current)" : ""}<textarea name="secret" rows="3" autocomplete="off" spellcheck="false" ${id ? "" : "required"}></textarea></label>
    <label>Enable secret (switches) or key passphrase - optional<input name="enable_secret" type="password" autocomplete="new-password"></label>
    <label>Notes<input name="notes" value="${esc(c.notes)}" placeholder="scope, owner, rotation date"></label>
    <div class="row"><button class="primary">Save</button><button type="button" data-close>Cancel</button></div><p class="err"></p></form>`,
  async (d) => { await api(id ? "/api/credentials/" + id : "/api/credentials", { method: id ? "PUT" : "POST", body: d }); route(); });
};

// ---------- staff & roles
VIEWS.staff = async (v) => {
  const tab = sessionStorage.getItem("stab") || "people";
  const [users, teams, roles] = await Promise.all([api("/api/users"), api("/api/teams"), api("/api/roles")]);
  Object.assign(VIEWS, { _users: users, _teams: teams, _roles: roles });
  const tabs = [["people", `People (${users.length})`], ["teams", `Teams (${teams.length})`], ["roles", `Roles (${roles.length})`]];
  let body = "";
  if (tab === "people") body = `<div class="row" style="margin-bottom:10px"><p class="help grow" style="margin:0">Everyone who signs in: requesters and helpdesk staff. A person's <b>role</b> decides what they can do; their <b>teams</b> decide which tickets they see and get assigned.</p><button class="primary" data-act="userEdit">Add person</button></div>
    <div class="card"><table><tr><th>Name</th><th>Title</th><th>Role</th><th>Teams</th><th>State</th><th></th></tr>
    ${users.map((u) => `<tr><td><b>${esc(u.full_name || u.username)}</b><div class="muted">${esc(u.username)}${u.email ? " · " + esc(u.email) : ""}${u.phone ? " · " + esc(u.phone) : ""}</div></td><td>${esc(u.title)}${u.skills ? `<div class="muted">${esc(u.skills)}</div>` : ""}</td>
      <td>${badge(u.role_label || u.role, "k")}</td><td>${u.teams.map((t) => `<span class="badge">${esc(t)}</span>`).join(" ")}</td>
      <td>${u.disabled ? badge("disabled", "s-failed") : u.must_change ? badge("must change pw") : u.available ? badge("available", "r-read_only") : badge("away")}</td><td><button data-act="userEdit" data-id="${u.id}">Edit</button></td></tr>`).join("")}</table></div>`;
  if (tab === "teams") body = `<div class="row" style="margin-bottom:10px"><p class="help grow" style="margin:0">The AI sorts each ticket into a category; it is routed to the team that handles that category. Team members see their team's queue. Turn on auto-assignment in Settings to also give it to the least-busy available member.</p><button class="primary" data-act="teamEdit">Add team</button></div>
    <div class="formgrid" style="grid-template-columns:repeat(auto-fill,minmax(300px,1fr))">${teams.map((t) => `<div class="card stack" style="gap:6px"><div class="row"><h3 class="grow" style="margin:0">${esc(t.name)}</h3><button data-act="teamEdit" data-id="${t.id}">Edit</button></div>
      ${t.description ? `<div class="muted">${esc(t.description)}</div>` : ""}<div>${t.categories.map((c) => `<span class="badge">${esc(META.categories[c] || c)}</span>`).join(" ") || '<span class="muted">No categories: nothing is routed here automatically</span>'}</div>
      <div class="muted">${t.open_n} open · ${t.unassigned_n} unassigned${t.email ? " · " + esc(t.email) : ""}</div>
      <div>${t.members.map((m) => `<span class="badge ${m.available ? "r-read_only" : ""}">${esc(m.full_name || m.username)}${m.is_lead ? " ★" : ""}</span>`).join(" ") || '<span class="muted">No members</span>'}</div></div>`).join("") || '<p class="muted">No teams yet.</p>'}</div>`;
  if (tab === "roles") {
    const perms = Object.keys(META.permissions);
    body = `<div class="row" style="margin-bottom:10px"><p class="help grow" style="margin:0">Roles are sets of permissions. Edit the built-in tiers to match how your helpdesk works, or add your own. Administrator always has everything. Only an administrator can grant credentials, settings or monitoring setup.</p><button class="primary" data-act="roleEdit">Add role</button></div>
    <div class="card" style="overflow-x:auto"><table><tr><th>Permission</th>${roles.map((r) => `<th style="text-transform:none;white-space:nowrap">${esc(r.label)}<div class="muted" style="font-weight:400">${r.people} people</div>${r.name !== "admin" ? `<button class="link" data-act="roleEdit" data-id="${esc(r.name)}">edit</button>` : ""}</th>`).join("")}</tr>
    ${perms.map((p) => `<tr><td><b>${esc(p)}</b><div class="muted">${esc(META.permissions[p])}</div></td>${roles.map((r) => `<td style="text-align:center">${r.permissions.includes(p) ? '<span style="color:var(--ok)">✔</span>' : '<span class="muted">·</span>'}</td>`).join("")}</tr>`).join("")}</table></div>`;
  }
  v.innerHTML = `<h2>Staff &amp; roles</h2><div class="tabs">${tabs.map(([k, l]) => `<button class="${k === tab ? "primary" : ""}" data-act="staffTab" data-id="${k}">${l}</button>`).join("")}</div>${body}`;
};
actions.staffTab = ({ id }) => { sessionStorage.setItem("stab", id); route(); };

actions.userEdit = async ({ id }) => {
  const u = (VIEWS._users || []).find((x) => String(x.id) === id) || { role: "user", available: 1, team_ids: [] };
  const roles = VIEWS._roles || [];
  modal(`<form class="stack" autocomplete="off"><h3>${id ? "Edit" : "Add"} person</h3><div class="formgrid">
    <label>Username<input name="username" value="${esc(u.username)}" ${id ? "readonly" : "required"}></label>
    <label>Full name<input name="full_name" value="${esc(u.full_name)}"></label>
    <label>Email<input name="email" type="email" value="${esc(u.email)}"></label>
    <label>Phone<input name="phone" value="${esc(u.phone)}"></label>
    <label>Job title<input name="title" value="${esc(u.title)}" placeholder="Service desk analyst"></label>
    <label>Role<select name="role">${roles.map((r) => `<option value="${esc(r.name)}" ${r.name === u.role ? "selected" : ""}>${esc(r.label)}</option>`).join("")}</select></label></div>
    <div class="muted" id="roleDesc"></div>
    <label>Skills / specialities (helps leads assign work)<input name="skills" value="${esc(u.skills)}" placeholder="Windows, Exchange, Cisco"></label>
    <div><b>Teams</b><div class="row" style="margin-top:4px">${(VIEWS._teams || []).map((t) => `<label class="inline"><input type="checkbox" name="team" value="${t.id}" ${u.team_ids.includes(t.id) ? "checked" : ""}> ${esc(t.name)}</label>`).join("") || '<span class="muted">No teams yet</span>'}</div></div>
    <label>${id ? "Reset password (optional)" : "Temporary password"}<input name="password" type="password" autocomplete="new-password" ${id ? "" : "required"}></label>
    <div class="row"><label class="inline"><input type="checkbox" name="available" ${u.available ? "checked" : ""}> Available for new tickets</label>
    ${id ? `<label class="inline"><input type="checkbox" name="disabled" ${u.disabled ? "checked" : ""}> Disabled</label>` : ""}</div>
    <p class="muted">They must choose a new password at their next sign-in.</p>
    <div class="row"><button class="primary">Save</button><button type="button" data-close>Cancel</button></div><p class="err"></p></form>`,
  async (d, f) => {
    d.disabled = !!f.disabled?.checked; d.available = f.available.checked;
    d.team_ids = [...f.querySelectorAll('input[name="team"]:checked')].map((x) => Number(x.value)); delete d.team;
    await api(id ? "/api/users/" + id : "/api/users", { method: id ? "PUT" : "POST", body: d }); route();
  });
  const f = $("#modalBody form"); const show = () => { const r = roles.find((x) => x.name === f.role.value); $("#roleDesc").textContent = r ? r.description : ""; };
  f.role.addEventListener("change", show); show();
};

actions.teamEdit = async ({ id }) => {
  const t = (VIEWS._teams || []).find((x) => String(x.id) === id) || { categories: [], members: [] };
  const users = (VIEWS._users || []).filter((u) => !u.disabled && u.role !== "user");
  const mem = new Map(t.members.map((m) => [m.user_id, m.is_lead]));
  modal(`<form class="stack"><h3>${id ? "Edit" : "Add"} team</h3><div class="formgrid">
    <label>Name<input name="name" value="${esc(t.name)}" required placeholder="Network"></label>
    <label>Team email (optional)<input name="email" value="${esc(t.email)}"></label></div>
    <label>Description<input name="description" value="${esc(t.description)}" placeholder="Switches, Wi-Fi, VPN, firewall"></label>
    <div><b>Handles these ticket categories</b><div class="formgrid" style="margin-top:4px">${Object.entries(META.categories).map(([k, l]) => `<label class="inline"><input type="checkbox" name="cat" value="${k}" ${t.categories.includes(k) ? "checked" : ""}> ${esc(l)}</label>`).join("")}</div></div>
    <div><b>Members</b> <span class="muted">(★ = team lead)</span><table style="margin-top:4px"><tr><th>Person</th><th>Role</th><th>Member</th><th>Lead</th></tr>
      ${users.map((u) => `<tr><td>${esc(u.full_name || u.username)}</td><td class="muted">${esc(u.role_label)}</td><td><input type="checkbox" name="mem" value="${u.id}" ${mem.has(u.id) ? "checked" : ""}></td><td><input type="checkbox" name="lead" value="${u.id}" ${mem.get(u.id) ? "checked" : ""}></td></tr>`).join("") || '<tr><td colspan="4" class="muted">Add staff under People first (requesters are not listed).</td></tr>'}</table></div>
    <div class="row"><button class="primary">Save</button><button type="button" data-close>Cancel</button>${id ? '<span class="grow"></span><button type="button" class="danger" id="teamDel">Delete team</button>' : ""}</div><p class="err"></p></form>`,
  async (d, f) => {
    const leads = new Set([...f.querySelectorAll('input[name="lead"]:checked')].map((x) => Number(x.value)));
    const members = [...new Set([...f.querySelectorAll('input[name="mem"]:checked')].map((x) => Number(x.value)).concat([...leads]))].map((u) => ({ user_id: u, is_lead: leads.has(u) }));
    const body = { name: d.name, email: d.email, description: d.description, categories: [...f.querySelectorAll('input[name="cat"]:checked')].map((x) => x.value), members };
    await api(id ? "/api/teams/" + id : "/api/teams", { method: id ? "PUT" : "POST", body }); route();
  });
  $("#teamDel")?.addEventListener("click", async () => { if (confirm("Delete this team? Its tickets become unrouted.")) { await api("/api/teams/" + id, { method: "DELETE" }).catch(fail); closeModal(); route(); } });
};

actions.roleEdit = async ({ id }) => {
  const r = (VIEWS._roles || []).find((x) => x.name === id) || { permissions: [], builtin: 0 };
  modal(`<form class="stack"><h3>${id ? "Edit role: " + esc(r.label) : "Add role"}</h3><div class="formgrid">
    <label>Display name<input name="label" value="${esc(r.label)}" required placeholder="Desktop support"></label>
    ${id ? "" : '<label>Short name (optional)<input name="name" placeholder="desktop_support"></label>'}</div>
    <label>What this role is for<input name="description" value="${esc(r.description)}"></label>
    <div><b>Permissions</b>${Object.entries(META.permissions).map(([p, d]) => `<label class="inline" style="align-items:flex-start;margin:4px 0"><input type="checkbox" name="perm" value="${p}" ${r.permissions.includes(p) ? "checked" : ""} ${ME.role !== "admin" && ["credentials.manage", "settings.manage", "monitoring.manage"].includes(p) && !can(p) ? "disabled" : ""}> <span><b>${p}</b><br><span class="muted">${esc(d)}</span></span></label>`).join("")}</div>
    <div class="row"><button class="primary">Save</button><button type="button" data-close>Cancel</button>${id && !r.builtin ? '<span class="grow"></span><button type="button" class="danger" id="roleDel">Delete role</button>' : ""}</div><p class="err"></p></form>`,
  async (d, f) => {
    const body = { label: d.label, name: d.name || "", description: d.description, permissions: [...f.querySelectorAll('input[name="perm"]:checked')].map((x) => x.value) };
    await api(id ? "/api/roles/" + id : "/api/roles", { method: id ? "PUT" : "POST", body }); route();
  });
  $("#roleDel")?.addEventListener("click", async () => { if (confirm("Delete this role?")) { await api("/api/roles/" + id, { method: "DELETE" }).catch(fail); closeModal(); route(); } });
};

// ---------- settings
VIEWS.settings = async (v) => {
  const [s, m, creds] = await Promise.all([api("/api/settings"), api("/api/ollama/models"), api("/api/credentials").catch(() => [])]);
  const opt = (k, label, help = "") => `<label class="inline"><input type="checkbox" name="${k}" ${s[k] === "1" ? "checked" : ""}> ${label}</label>${help ? `<div class="muted" style="margin:-6px 0 4px 24px">${help}</div>` : ""}`;
  v.innerHTML = `<form id="setf" class="stack" style="max-width:860px">
  <div class="card stack"><h3>AI engine (Ollama)</h3><div class="formgrid">
    <label>Ollama URL<input name="ollama_url" value="${esc(s.ollama_url)}"></label>
    <label>Model ${m.ok ? "" : '<span class="err">(server unreachable)</span>'}<select name="ollama_model">${[...new Set([s.ollama_model, ...(m.models || [])])].map((x) => `<option ${x === s.ollama_model ? "selected" : ""}>${esc(x)}</option>`).join("")}</select></label>
    <label>Temperature<input name="ollama_temperature" value="${esc(s.ollama_temperature)}"></label>
    <label>Request timeout (s)<input name="ollama_timeout" value="${esc(s.ollama_timeout)}"></label>
    <label>Requests to Ollama at once<input name="ollama_concurrency" value="${esc(s.ollama_concurrency)}"></label>
    <label>Max tool rounds per turn<input name="agent_max_rounds" value="${esc(s.agent_max_rounds)}"></label>
    <label>Remote command timeout (s)<input name="command_timeout" value="${esc(s.command_timeout)}"></label></div>
    ${opt("ollama_think", "Let the model \"think\" before answering (only for models that support it)", "Better on hard problems but much slower: about 3 minutes per step instead of 25 seconds with qwen4.")}
    ${m.ok ? `<p class="muted">Connected - ${m.models.length} models available.</p>` : `<p class="err">${esc(m.error)}</p>`}
    <p class="muted">Recommended: qwen4:latest (best answers on this server). llama3.1:8b is a lighter fallback.</p></div>
  <div class="card stack"><h3>Automation &amp; safety</h3>
    ${opt("auto_approve_read_only", "Run proven read-only diagnostics automatically", "Commands like df -h, journalctl, Get-WinEvent, show logging. Anything else always waits for someone whose role can approve changes.")}
    ${opt("auto_assign", "Auto-assign routed tickets", "After the AI routes a ticket to a team, give it to the available member with the fewest open tickets.")}
    ${opt("auto_fix_enabled", "AI auto-fix (premium)", "Lets the AI run fix templates marked Auto on systems that allow it, without waiting for approval. See Fix templates.")}</div>
  <div class="card stack"><h3>Monitoring alerts that should not open tickets</h3>
    <label>WebMonitor device types (comma separated)<input name="alert_ignore_device_types" value="${esc(s.alert_ignore_device_types)}" placeholder="camera,tv"></label>
    <div class="muted" style="margin-top:-6px">WebMonitor types include server, switch, ap, router, nas, desktop, printer, iot, tv, camera, console, mobile.</div>
    <label>Name patterns (one regular expression per line, case-insensitive)<textarea name="alert_ignore_patterns" rows="3" spellcheck="false">${esc(s.alert_ignore_patterns)}</textarea></label>
    <div class="muted" style="margin-top:-6px">Skipped alerts are recorded in the audit log as <code>alert_ignored</code>.</div></div>
  <div class="card stack"><h3>Internet lookups</h3>
    ${opt("internet_search_enabled", "Allow the AI to search the internet for known fixes")}
    ${opt("redact_before_search", "Strip IP addresses, host names and usernames from queries before they leave the network")}
    <label>SearXNG URL (optional, self-hosted search; blank = DuckDuckGo)<input name="searxng_url" value="${esc(s.searxng_url)}" placeholder="http://192.0.2.10:8888"></label></div>
  <div class="card stack"><h3>Single sign-on ${ME.edition.features.includes("sso") ? "" : '<span class="badge">Premium</span>'}</h3>
    ${opt("ldap_enabled", "Active Directory / LDAP sign-in", "People sign in with their network username and password. Local accounts such as hdadmin keep working.")}
    <div class="formgrid"><label>LDAP URL<input name="ldap_url" value="${esc(s.ldap_url)}" placeholder="ldaps://dc01.corp.example:636"></label>
      <label>Base DN<input name="ldap_base_dn" value="${esc(s.ldap_base_dn)}" placeholder="DC=corp,DC=example"></label>
      <label>Service account<select name="ldap_credential_id"><option value="">-</option>${creds.map((c) => `<option value="${c.id}" ${String(c.id) === s.ldap_credential_id ? "selected" : ""}>${esc(c.name)}</option>`).join("")}</select></label>
      <label>Role for people with no mapped group<select name="ldap_default_role">${META.roles.filter((r) => r.name !== "admin").map((r) => `<option value="${r.name}" ${r.name === s.ldap_default_role ? "selected" : ""}>${esc(r.label)}</option>`).join("")}</select></label></div>
    <label>User filter<input name="ldap_user_filter" value="${esc(s.ldap_user_filter)}"></label>
    <label>Group to role map (one per line: group = role)<textarea name="ldap_role_map" rows="3" spellcheck="false" placeholder="Helpdesk-L2 = tech&#10;CN=IT-Admins,OU=Groups,DC=corp,DC=example = admin">${esc(s.ldap_role_map)}</textarea></label>
    <div><button type="button" data-act="ldapTest">Test LDAP connection</button></div>
    <hr style="border:none;border-top:1px solid var(--line);width:100%">
    ${opt("oidc_enabled", "Microsoft Entra ID / Google sign-in (OpenID Connect)", "Adds a 'Sign in with …' button. Register this app with your provider using the redirect address shown below.")}
    <div class="formgrid"><label>Button name<input name="oidc_name" value="${esc(s.oidc_name)}" placeholder="Microsoft"></label>
      <label>Issuer URL<input name="oidc_issuer" value="${esc(s.oidc_issuer)}" placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0"></label>
      <label>Client (application) ID<input name="oidc_client_id" value="${esc(s.oidc_client_id)}"></label>
      <label>Client secret (credential)<select name="oidc_credential_id"><option value="">- none (public client) -</option>${creds.map((c) => `<option value="${c.id}" ${String(c.id) === s.oidc_credential_id ? "selected" : ""}>${esc(c.name)}</option>`).join("")}</select></label>
      <label>This helpdesk's public address<input name="oidc_public_url" value="${esc(s.oidc_public_url)}" placeholder="https://helpdesk.example.com:8443"></label>
      <label>Role for people with no mapped group<select name="oidc_default_role">${META.roles.filter((r) => r.name !== "admin").map((r) => `<option value="${r.name}" ${r.name === s.oidc_default_role ? "selected" : ""}>${esc(r.label)}</option>`).join("")}</select></label></div>
    <div class="muted">Redirect address to register: <code>${esc((s.oidc_public_url || location.origin).replace(/\/$/, ""))}/api/sso/oidc/callback</code>. Entra: add a "groups" claim to the token to map roles by group ID. Google: map your Workspace domain, e.g. <code>example.com = user</code>.</div>
    <label>Group / app-role to role map (one per line: group-id-or-name = role)<textarea name="oidc_role_map" rows="3" spellcheck="false">${esc(s.oidc_role_map)}</textarea></label></div>
  <div class="card stack"><h3>Email</h3>
    ${opt("email_enabled", "Open tickets from email and send updates by email", "The helpdesk checks the mailbox below for unread email. A new email opens a ticket; a reply to one of our emails is added to its ticket.")}
    <div id="emailStatus" class="muted"></div>
    <div class="formgrid"><label>Helpdesk email address<input name="email_address" value="${esc(s.email_address)}" placeholder="helpdesk@example.com"></label>
      <label>Sender name on emails<input name="email_from_name" value="${esc(s.email_from_name)}" placeholder="${esc(s.org_name)}"></label>
      <label>Mailbox login (credential)<select name="email_credential_id"><option value="">-</option>${creds.map((c) => `<option value="${c.id}" ${String(c.id) === s.email_credential_id ? "selected" : ""}>${esc(c.name)}</option>`).join("")}</select></label>
      <label>Username (blank = the credential's username)<input name="email_username" value="${esc(s.email_username)}" autocomplete="off"></label></div>
    <div class="formgrid"><label>IMAP server (incoming)<input name="email_imap_host" value="${esc(s.email_imap_host)}" placeholder="outlook.office365.com"></label>
      <label>IMAP port<input name="email_imap_port" value="${esc(s.email_imap_port)}"></label>
      <label>IMAP security<select name="email_imap_security">${[["ssl", "SSL/TLS"], ["starttls", "STARTTLS"], ["none", "None (not recommended)"]].map(([k, l]) => `<option value="${k}" ${k === s.email_imap_security ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      <label>Folder<input name="email_folder" value="${esc(s.email_folder)}"></label>
      <label>SMTP server (outgoing, blank = IMAP server)<input name="email_smtp_host" value="${esc(s.email_smtp_host)}" placeholder="smtp.office365.com"></label>
      <label>SMTP port<input name="email_smtp_port" value="${esc(s.email_smtp_port)}"></label>
      <label>SMTP security<select name="email_smtp_security">${[["starttls", "STARTTLS"], ["ssl", "SSL/TLS"], ["none", "None"]].map(([k, l]) => `<option value="${k}" ${k === s.email_smtp_security ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      <label>Check for new email every (seconds)<input name="email_poll_seconds" value="${esc(s.email_poll_seconds)}"></label></div>
    ${opt("email_smtp_auth", "Sign in to the SMTP server with the mailbox login", "Turn off only for an internal relay that accepts mail without signing in.")}
    <div class="formgrid"><label>Email from someone without an account<select name="email_new_senders">${[["create", "Create a requester account for them"], ["domains", "Create an account only for the domains below"], ["known", "Ignore it (accounts must exist first)"]].map(([k, l]) => `<option value="${k}" ${k === s.email_new_senders ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      <label>Allowed domains (comma separated)<input name="email_allowed_domains" value="${esc(s.email_allowed_domains)}" placeholder="example.com, example.ca"></label>
      <label>Role for new accounts<select name="email_new_sender_role">${META.roles.filter((r) => r.name !== "admin").map((r) => `<option value="${r.name}" ${r.name === s.email_new_sender_role ? "selected" : ""}>${esc(r.label)}</option>`).join("")}</select></label>
      <label>Email updates to requesters<select name="email_notify">${[["email", "For tickets opened by email"], ["all", "For every ticket (requester needs an address)"], ["off", "Never"]].map(([k, l]) => `<option value="${k}" ${k === s.email_notify ? "selected" : ""}>${l}</option>`).join("")}</select></label></div>
    <div class="muted">Updates include replies from the AI assistant and technicians, never internal notes. Works with any mailbox that allows IMAP and SMTP with a password: Gmail and Google Workspace (turn on IMAP, use an app password), Exchange on-premises, and most hosting providers. Microsoft 365 / Exchange Online no longer accepts passwords for IMAP, so it is not supported yet.</div>
    <div class="row"><button type="button" data-act="emailTest">Test connection</button><button type="button" data-act="emailPoll">Check for new email now</button></div></div>
  <div class="card stack"><h3>General</h3><label>Organisation name<input name="org_name" value="${esc(s.org_name)}"></label></div>
  <div><button class="primary">Save settings</button></div></form>`;
  $("#setf").addEventListener("submit", async (e) => {
    e.preventDefault(); const f = e.target; const d = formData(f);
    ["auto_approve_read_only", "internet_search_enabled", "redact_before_search", "ollama_think", "auto_assign", "auto_fix_enabled", "ldap_enabled", "oidc_enabled", "email_enabled", "email_smtp_auth"].forEach((k) => (d[k] = f[k].checked ? "1" : "0"));
    try { await api("/api/settings", { method: "PUT", body: d }); toast("Saved"); route(); } catch (err) { fail(err); }
  });
  api("/api/email/status").then((st) => {
    const el = $("#emailStatus"); if (!el || s.email_enabled !== "1") return;
    const line = (label, x) => x ? `${label} ${ago(x.at)}: ${x.ok ? "OK" : `<span class="err">${esc(x.detail)}</span>`}${x.ok && x.detail ? ` (${esc(x.detail)})` : ""}` : `${label}: not yet`;
    el.innerHTML = [line("Last check", st.poll), line("Last send", st.send), `${st.received_today} email tickets and replies in the last 24 h`,
      st.waiting ? `${st.waiting} update(s) waiting to send` : ""].filter(Boolean).join(" &middot; ") +
      (st.failed.length ? `<div class="err">Sending problem: ${esc(st.failed[0].error || "")}</div>` : "");
  }).catch(() => {});
};

// ---------- audit
VIEWS.audit = async (v) => {
  const rows = await api("/api/audit?limit=500");
  v.innerHTML = `<h2>Audit log</h2><p class="help">Every sign-in, credential change, approval and command the helpdesk runs is recorded here.</p><div class="card"><table><tr><th>When</th><th>Who</th><th>Event</th><th>Detail</th></tr>
  ${rows.map((r) => `<tr><td style="white-space:nowrap">${when(r.ts)}</td><td>${esc(r.actor)}</td><td>${esc(r.event)}</td><td><code style="font-size:12px">${esc(r.detail)}</code></td></tr>`).join("")}</table></div>`;
};

actions.emailTest = async () => {
  const me = ME.email || "";
  modal(`<h3>Test email</h3><p class="muted">Save settings first if you just changed them. Uses the saved mailbox settings.</p>
    <label>Also send a test email to (optional)<input id="etTo" value="${esc(me)}" placeholder="you@example.com"></label>
    <div class="row"><button class="primary" id="etGo">Test</button><button data-close>Cancel</button></div><pre id="etOut" style="display:none"></pre>`);
  $("#etGo").onclick = async () => {
    const out = $("#etOut"); out.style.display = ""; out.textContent = "Connecting…";
    try { const r = await api("/api/email/test", { body: { send_to: $("#etTo").value.trim() } }); out.textContent = (r.ok ? "Everything worked.\n\n" : "Something failed.\n\n") + r.output; } catch (err) { out.textContent = err.message; }
  };
};
actions.emailPoll = async () => {
  modal('<p><span class="spinner"></span> Checking the mailbox…</p>');
  try { const r = await api("/api/email/poll", { body: {} }); $("#modalBody").innerHTML = `<h3>${r.ok ? "Checked" : "Failed"}</h3><pre>${esc(r.output)}</pre><button data-close>Close</button>`; }
  catch (err) { $("#modalBody").innerHTML = `<h3>Failed</h3><p class="err">${esc(err.message)}</p><button data-close>Close</button>`; }
};
actions.ldapTest = async () => { modal('<p><span class="spinner"></span> Connecting…</p>'); const r = await api("/api/sso/ldap/test", { body: {} }); $("#modalBody").innerHTML = `<h3>${r.ok ? "Connected" : "Failed"}</h3><pre>${esc(r.output)}</pre><p class="muted">Save settings first if you just changed them.</p><button data-close>Close</button>`; };

// ---------- licence
VIEWS.licence = async (v) => {
  const L = await api("/api/licence");
  const statusTxt = { none: "No licence installed - free edition", valid: "Licence active", grace: "Licence expired - grace period", expired: "Licence expired", invalid: "Licence not valid", wrong_install: "Licence is for another installation" }[L.status];
  const meter = (k) => { const cap = L.limits[k], used = L.usage[k]; const pct = cap ? Math.min(100, Math.round((used / cap) * 100)) : 0;
    return `<div style="margin-bottom:10px"><div class="row"><span class="grow">${esc(L.limit_labels[k].charAt(0).toUpperCase() + L.limit_labels[k].slice(1))}</span><b>${used}${cap ? " / " + cap : " (unlimited)"}</b></div>${cap ? `<div style="height:6px;background:var(--tool);border-radius:3px"><div style="height:6px;width:${pct}%;background:${pct >= 90 ? "var(--bad)" : "var(--accent)"};border-radius:3px"></div></div>` : ""}</div>`; };
  v.innerHTML = `<h2>Licence</h2><div class="grid2"><div class="stack">
    <div class="card stack"><div class="row"><h3 class="grow" style="margin:0">${esc(L.edition === "free" ? "Free edition" : L.edition.replace(/_/g, " ") + " edition")}</h3>${badge(statusTxt, L.status === "valid" ? "r-read_only" : L.status === "none" ? "k" : "s-failed")}</div>
      ${L.customer ? `<div>Licensed to <b>${esc(L.customer)}</b>${L.email ? " · " + esc(L.email) : ""}</div><div class="muted">Expires: ${esc(L.expires || "never")} · licence ${esc(L.lid)}</div>` : ""}
      ${L.message ? `<p class="${L.status === "grace" ? "muted" : "err"}">${esc(L.message)}</p>` : ""}
      <div>${Object.entries(L.feature_labels).map(([k, d]) => `<div>${L.features.includes(k) ? '<span style="color:var(--ok)">✔</span>' : '<span class="muted">✕</span>'} ${esc(d)}</div>`).join("")}</div></div>
    <div class="card"><h3>Usage</h3>${Object.keys(L.limit_labels).map(meter).join("")}<p class="muted">AI usage resets on the 1st of each month.</p></div></div>
    <div class="stack"><div class="card stack"><h3>Install a licence</h3>
      <p class="muted">Subscriptions are invoiced by Treeline Software. Send this installation ID with your order; you will receive a licence block to paste here.</p>
      <div class="row"><code style="font-size:13px" id="iid">${esc(L.install_id)}</code><button data-act="copyIid">Copy</button></div>
      <form id="licForm" class="stack"><textarea name="text" rows="9" spellcheck="false" placeholder="-----BEGIN TREELINE LICENCE-----" required style="font-family:ui-monospace,monospace;font-size:12px"></textarea>
      <div class="row"><button class="primary">Install licence</button>${L.status !== "none" ? '<span class="grow"></span><button type="button" class="danger" data-act="licRemove">Remove licence</button>' : ""}</div><p class="err"></p></form>
      <p class="muted">Get a subscription: <a href="${esc(L.upgrade_url)}" target="_blank" rel="noopener">${esc(L.upgrade_url.replace("https://", ""))}</a></p></div></div></div>`;
  $("#licForm").addEventListener("submit", async (e) => { e.preventDefault();
    try { await api("/api/licence", { method: "PUT", body: { text: e.target.text.value } }); toast("Licence installed"); boot(); } catch (err) { $(".err", e.target).textContent = err.message; } });
};
actions.copyIid = async () => { await navigator.clipboard.writeText($("#iid").textContent).catch(() => {}); toast("Installation ID copied"); };
actions.licRemove = async () => { if (confirm("Remove the licence? Paid features switch off and the free-edition limits apply.")) { await api("/api/licence", { method: "DELETE" }); boot(); } };

// ---------- AI auto-fix templates
VIEWS.fixes = async (v) => {
  const F = await api("/api/fixes"); VIEWS._fixes = F.templates; const admin = can("settings.manage");
  v.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow">Fix templates</h2>${admin ? '<button class="primary" data-act="fixEdit">Add template</button>' : ""}</div>
  ${F.licensed ? "" : '<p class="help"><b>Premium feature.</b> On the free edition the AI can still use these templates, but every fix waits for approval. With a subscription, templates marked <b>Auto</b> run on their own on systems that allow it. <a href="#licence">Licence</a></p>'}
  <p class="help">The AI picks a template and fills in only the listed parameters, each checked against a strict pattern, so it cannot write its own commands. A fix runs without approval only when: the licence includes auto-fix, <b>AI auto-fix</b> is on in Settings (${F.enabled ? "on" : "off"}), the template is marked Auto, and the system has <b>Allow AI auto-fix</b> ticked (${F.opted_in_hosts.length ? esc(F.opted_in_hosts.join(", ")) : "none yet"}). Each run is followed by the template's verify command and recorded in the audit log.</p>
  <div class="card"><table><tr><th>Template</th><th>For</th><th>Command</th><th>Parameters</th><th>Auto</th><th>On</th><th></th></tr>
  ${F.templates.map((t) => `<tr><td><b>${esc(t.name)}</b><div class="muted">${esc(t.description)}</div></td><td>${esc(t.family)}</td><td><code style="font-size:11px;white-space:pre-wrap">${esc(t.command)}</code>${t.verify ? `<div class="muted" style="font-size:11px">verify: <code>${esc(t.verify)}</code></div>` : ""}</td>
    <td>${t.params.map((p) => `<code style="font-size:11px">${esc(p.name)}</code>`).join(" ") || "-"}</td>
    <td>${admin ? `<input type="checkbox" data-fix="${t.id}" data-k="auto" ${t.auto ? "checked" : ""}>` : t.auto ? "✔" : ""}</td><td>${admin ? `<input type="checkbox" data-fix="${t.id}" data-k="enabled" ${t.enabled ? "checked" : ""}>` : t.enabled ? "✔" : ""}</td>
    <td>${admin && !t.builtin ? `<button data-act="fixEdit" data-id="${t.id}">Edit</button>` : t.builtin ? '<span class="muted">built-in</span>' : ""}</td></tr>`).join("")}</table></div>`;
  v.querySelectorAll("input[data-fix]").forEach((cb) => cb.addEventListener("change", async () => {
    const t = F.templates.find((x) => String(x.id) === cb.dataset.fix); t[cb.dataset.k] = cb.checked ? 1 : 0;
    try { await api("/api/fixes/" + t.id, { method: "PUT", body: { ...t, auto: !!t.auto, enabled: !!t.enabled, verify: t.verify || "", rollback: t.rollback || "" } }); toast("Saved"); } catch (e) { fail(e); route(); }
  }));
};
actions.fixEdit = async ({ id }) => {
  const t = (VIEWS._fixes || []).find((x) => String(x.id) === id) || { family: "linux", params: [], auto: 0, enabled: 1 };
  modal(`<form class="stack"><h3>${id ? "Edit" : "Add"} fix template</h3><div class="formgrid">
    <label>Name<input name="name" value="${esc(t.name)}" required pattern="[a-z0-9_]{2,60}" placeholder="restart_app_pool"></label>
    <label>For<select name="family">${["linux", "windows", "network"].map((f) => `<option ${f === t.family ? "selected" : ""}>${f}</option>`).join("")}</select></label></div>
    <label>Description (the AI reads this)<input name="description" value="${esc(t.description)}" required></label>
    <label>Command - use {param} placeholders<textarea name="command" rows="3" spellcheck="false" required>${esc(t.command)}</textarea></label>
    <label>Verify command (runs after the fix)<input name="verify" value="${esc(t.verify)}"></label>
    <label>Parameters - one per line: name = regular expression the value must fully match<textarea name="params" rows="2" spellcheck="false" placeholder="pool = [A-Za-z0-9 ._-]{1,60}">${esc(t.params.map((p) => p.name + " = " + p.pattern).join("\n"))}</textarea></label>
    <div class="row"><label class="inline"><input type="checkbox" name="auto" ${t.auto ? "checked" : ""}> Auto (may run without approval)</label><label class="inline"><input type="checkbox" name="enabled" ${t.enabled ? "checked" : ""}> Enabled</label></div>
    <div class="row"><button class="primary">Save</button><button type="button" data-close>Cancel</button>${id ? '<span class="grow"></span><button type="button" class="danger" id="fixDel">Delete</button>' : ""}</div><p class="err"></p></form>`,
  async (d, f) => {
    const params = d.params.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.indexOf("="); return { name: l.slice(0, i).trim(), pattern: l.slice(i + 1).trim() }; });
    await api(id ? "/api/fixes/" + id : "/api/fixes", { method: id ? "PUT" : "POST", body: { ...d, params, auto: f.auto.checked, enabled: f.enabled.checked, rollback: "" } }); route();
  });
  $("#fixDel")?.addEventListener("click", async () => { if (confirm("Delete this template?")) { await api("/api/fixes/" + id, { method: "DELETE" }).catch(fail); closeModal(); route(); } });
};

boot();
