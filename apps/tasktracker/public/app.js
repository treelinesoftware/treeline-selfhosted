'use strict';
// ---------- helpers ----------
const $ = (s, r = document) => r.querySelector(s);
// Builds DOM nodes. Text always goes in as text, never as HTML.
function h(tag, props, ...kids) {
  const [name, ...cls] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (cls.length) el.className = cls.join(' ');
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className += ` ${v}`;
    else if (k === 'key') el.dataset.key = v;
    else if (k in el && typeof v !== 'string') el[k] = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}
async function api(method, url, body) {
  let res;
  try {
    res = await fetch(`/api${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
  } catch { throw new Error('Could not reach the server. Check your connection.'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && S.me) { S.me = null; boot(); }
    throw new Error(data.error || 'Something went wrong.');
  }
  return data;
}
let toastTimer;
// action {label, run} adds a button.
function toast(msg, bad, action) {
  const t = $('#toast');
  t.replaceChildren(msg, action ? h('button', { onclick: () => { t.className = ''; action.run(); } }, action.label) : ''); t.className = bad ? 'show bad' : 'show';
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.className = ''; }, bad || action ? 7000 : 3000);
}
// Runs an action, reports trouble, then reloads what is on screen.
async function act(fn, done) {
  try {
    const r = await fn();
    if (r?.warning) toast(r.warning, true); else if (r?.next) toast(`Completed. The next one is due ${dayWord(r.next)}.`); else if (done) toast(done);
    if (r?.trash) canUndo({ what: 'Moved to the trash', run: () => api('POST', `/trash/${r.trash}/restore`) }, !r.warning);
    await refresh();
    return r;
  } catch (e) { toast(e.message, true); await refresh().catch(() => {}); }
}
// The latest changes made on this page, for the Undo button and the Z key.
const undos = [];
function canUndo(change, show) {
  undos.push(change); if (undos.length > 30) undos.shift();
  if (show) toast(change.what, false, { label: 'Undo', run: () => undo(change) });
}
function undo(change = undos.at(-1)) {
  const at = undos.indexOf(change);
  if (at < 0) return toast('There is nothing to undo.');
  undos.splice(at, 1);
  return act(change.run, 'Undone');
}
async function copy(text, done = 'Link copied') {
  // navigator.clipboard is missing on plain http, so fall back to a selection.
  try { await navigator.clipboard.writeText(text); } catch {
    const t = h('textarea', { class: 'offscreen' }); t.value = text;
    ($('dialog[open]') || document.body).append(t); t.select(); document.execCommand('copy'); t.remove();
  }
  toast(done);
}
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = () => iso(new Date());
const shift = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return iso(d); };
function dueLabel(due) {
  if (due === today()) return 'Today';
  if (due === shift(1)) return 'Tomorrow';
  if (due === shift(-1)) return 'Yesterday';
  const d = new Date(`${due}T12:00`);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}
// The same inside a sentence: "today", not "Today".
const dayWord = (d) => dueLabel(d).replace(/^(Today|Tomorrow|Yesterday)$/, (w) => w.toLowerCase());
function ago(t) {
  const m = Math.round((Date.now() - new Date(t)) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  if (m < 1440) return `${Math.round(m / 60)} h ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
// Estimates are kept in minutes and typed as 2, 1.5, 30m or 1h 30m. A plain number means hours.
const hours = (m) => { const a = Math.floor(m / 60), b = Math.round(m % 60); return [a ? `${a}h` : '', b || !a ? `${b}m` : ''].filter(Boolean).join(' '); };
function minutes(s) {
  s = s.trim().toLowerCase().replace(',', '.');
  if (!s) return null;
  if (/^\d*\.?\d+$/.test(s)) return Math.round(Number(s) * 60);
  const m = /^(?:(\d*\.?\d+)\s*h(?:(?:ou)?rs?)?)?\s*(?:(\d+)\s*(?:m(?:in(?:ute)?s?)?)?)?$/.exec(s);
  if (!m) throw new Error('Type an estimate like 2, 1.5, 30m or 1h 30m.');
  return Math.round(Number(m[1] || 0) * 60) + Number(m[2] || 0);
}
// When subtasks have estimates they replace the parent's own, so work is never counted twice.
const ownWork = (t) => (t.sub_estimate ? 0 : t.estimate || 0);
const workLeft = (t) => (t.completed ? 0 : t.sub_estimate ? t.sub_left : t.estimate || 0);
const initials = (n) => n.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
const store = { get: (k, d) => localStorage.getItem(`tt.${k}`) ?? d, set: (k, v) => localStorage.setItem(`tt.${k}`, v) };
const lines = (s) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

const REPEAT = [['', 'Does not repeat'], ['daily', 'Every day'], ['weekdays', 'Every weekday'], ['weekly', 'Every week'], ['biweekly', 'Every 2 weeks'], ['monthly', 'Every month'], ['quarterly', 'Every 3 months'], ['yearly', 'Every year']];
// ---------- state ----------
const S = { me: null, data: null, task: null, search: null, showDone: store.get('done') === '1', nav: false, open: new Set(), zoom: store.get('zoom', 'weeks'), chartAt: null, month: null, kbq: '', kbp: '', filter: {}, filterOpen: false, filterFor: '', picking: false, picked: new Set(), pickAt: null, tracker: null, ideas: store.get('ideas', innerWidth > 1050 ? '1' : '0') === '1', newIdea: false };
const VIEWS = [['list', 'List'], ['board', 'Board'], ['calendar', 'Calendar'], ['timeline', 'Timeline'], ['completed', 'Completed'], ['messages', 'Messages'], ['kb', 'Knowledge base'], ['history', 'Activity']];
const MY_VIEWS = [['list', 'List'], ['board', 'Board'], ['calendar', 'Calendar'], ['completed', 'Completed']];
const viewOf = (views, v) => (views.some(([x]) => x === v) ? v : v === 'gantt' ? 'timeline' : 'list');
const route = () => {
  const [page = 'home', a, b, c] = location.hash.replace(/^#\/?/, '').split('/');
  if (page === 'p') return { page, id: Number(a), view: viewOf(VIEWS, b), task: Number(c) || null };
  if (page === 'tasks') return { page, view: viewOf(MY_VIEWS, a), task: Number(b) || null };
  if (page === 'home' || !page) return { page: 'home', task: Number(a) || null };
  if (page === 'search') { let q = ''; try { q = decodeURIComponent(a || ''); } catch { /* damaged link */ } return { page, q }; }
  if (page === 'time') return { page, span: a === 'month' ? 'month' : 'week', day: /^\d{4}-\d\d-\d\d$/.test(b) ? b : '', who: c === 'all' ? 'all' : 'me' };
  if (page === 'all' || page === 'plan') return { page, task: Number(a) || null };
  if (page === 'report') return { page, scope: /^[tp]\d+$/.test(a) ? a : 'all', week: /^\d{4}-\d\d-\d\d$/.test(b) ? b : '' };
  return { page, id: a, mode: b };
};
const go = (hash) => { if (location.hash === hash) refresh().catch((e) => toast(e.message, true)); else location.hash = hash; };
const teamOf = (id) => S.me.teams.find((t) => t.id === id);
const allProjects = () => S.me.teams.flatMap((t) => t.projects.filter((p) => !p.archived).map((p) => ({ ...p, team: t })));
const taskHash = (id) => { const r = route(), end = id ? `/${id}` : ''; return r.page === 'p' ? `#/p/${r.id}/${r.view}${end}` : r.page === 'tasks' ? `#/tasks/${r.view}${end}` : ['all', 'plan'].includes(r.page) ? `#/${r.page}${end}` : `#/home${end}`; };
const openTask = (t) => go(route().page === 'p' && route().id === t.project_id || ['home', 'tasks', 'all', 'plan'].includes(route().page) ? taskHash(t.id) : `#/p/${t.project_id}/list/${t.id}`);

let seq = 0;
async function refresh(quiet) {
  const r = route(), mine = ++seq;
  const load = { home: () => api('GET', `/dashboard?today=${today()}`), tasks: () => api('GET', r.view === 'completed' ? '/completed' : '/mytasks'), projects: () => api('GET', '/overview'), time: () => { const p = periodOf(r); return api('GET', `/time?from=${p.from}&to=${p.to}&who=${r.who}`); }, people: () => api('GET', '/people'), trash: () => api('GET', '/trash'), report: () => api('GET', `/report?scope=${r.scope}&week=${r.week}`), search: () => api('GET', `/search?all=1&q=${encodeURIComponent(r.q)}`), all: () => api('GET', '/people'), plan: () => api('GET', '/people'), kb: () => (!r.id ? api('GET', `/articles?q=${encodeURIComponent(S.kbq)}`) : r.id === 'new' ? {} : api('GET', `/articles/${r.id}`)), inbox: () => api('GET', '/inbox'), p: async () => {
    const more = { completed: 'completed', messages: 'messages', kb: 'articles', history: 'history' }[r.view];
    const [project, extra] = await Promise.all([api('GET', `/projects/${r.id}`), more ? api('GET', `/projects/${r.id}/${more}`) : null]);
    return { ...project, extra };
  }, team: () => (teamOf(Number(r.id))?.role === 'admin' ? api('GET', `/teams/${r.id}/manage`) : {}), admin: async () => { const [users, backup, mail] = await Promise.all([api('GET', '/admin/users'), api('GET', '/admin/backup'), api('GET', '/admin/mail')]); return { users, backup, mail }; } }[r.page];
  const [me, data, task] = await Promise.all([
    api('GET', '/me'), Promise.resolve(load ? load() : {}).catch((e) => ({ error: e.message })),
    r.task ? api('GET', `/tasks/${r.task}`).catch(() => null) : null]);
  if (mine !== seq) return; // a newer refresh is under way
  // Frequent checks only redraw when something changed.
  const seen = JSON.stringify([me, data, task, r]);
  if (quiet && seen === S.seen) return;
  S.seen = seen;
  const where = `${r.page}${r.page === 'p' ? r.id : ''}`;
  if (S.filterFor !== where) stopPicking();
  if (S.filterFor !== where) Object.assign(S, { filterFor: where, filter: {}, filterOpen: false, newIdea: false });
  Object.assign(S, { me, data, task, route: r });
  document.title = `${me.unread ? `(${me.unread}) ` : ''}TaskTracker`;
  render();
  if (!me.user.toured && me.teams.length && !$('dialog')) tour();
}

// Re-rendering between mouse down and mouse up would swallow the click, and
// during a drag it would cancel the drop, so hold it until the pointer is free.
let held = false, waiting = false;
const release = () => setTimeout(() => { held = false; if (waiting) { waiting = false; render(); } });
addEventListener('pointerdown', () => { held = true; }, true);
for (const e of ['pointerup', 'dragend', 'drop', 'change']) addEventListener(e, release, true);
addEventListener('pointercancel', () => { if (!dragging) release(); }, true);
let dragging = null;

function render() {
  if (!S.me) return;
  if (held) { waiting = true; return; }
  const a = document.activeElement;
  const keep = a?.dataset?.key && { key: a.dataset.key, value: a.value, at: a.selectionStart, dirty: a.dataset.dirty };
  const scroll = [...document.querySelectorAll('[data-scroll]')].map((e) => [e.dataset.scroll, e.scrollTop, e.scrollLeft]);
  const drafts = [...document.querySelectorAll('[data-draft]')].map((e) => [e.dataset.key, e.value]);
  const suggesting = !!$('.atmenu:not([hidden])');
  S2.rows.clear();
  $('#app').replaceChildren(shell());
  for (const [key, value] of drafts) { const e = $(`[data-key="${key}"]`); if (e && value) e.value = value; }
  for (const [k, top, left] of scroll) { const e = $(`[data-scroll="${k}"]`); if (e) { e.scrollTop = top; e.scrollLeft = left; } }
  document.querySelectorAll('textarea.grow').forEach(grow);
  hideTip();
  drawArrows();
  if (S.showComment && $(`[data-comment="${S.showComment}"]`)) { $(`[data-comment="${S.showComment}"]`).scrollIntoView({ block: 'center' }); S.showComment = null; }
  // Open a chart at today the first time; after that keep the reader's place.
  const g = $('.chart'), at = g && `${S.route.id}${S.zoom}`;
  if (g && S.chartAt !== at) g.scrollLeft = Math.max(0, Number(g.dataset.today) - 120);
  S.chartAt = at;
  if (keep) {
    const e = $(`[data-key="${keep.key}"]`);
    if (e) {
      if (keep.dirty) { e.value = keep.value; e.dataset.dirty = '1'; }
      e.focus({ preventScroll: true });
      try { e.setSelectionRange(keep.at, keep.at); } catch { /* not a text box */ }
      if (suggesting) e.dispatchEvent(new Event('input')); // bring the suggestions back
    }
  }
}
const grow = (t) => { t.style.height = 'auto'; t.style.height = `${t.scrollHeight + 2}px`; };

// ---------- shell ----------
function shell() {
  const main = page(route()); // first, because the bar for selected tasks needs the rows it draws
  const r = S.route; // the page the loaded data belongs to
  const link = (hash, label, on, ...extra) => h('a.nav', { href: hash, class: on ? 'on' : '', 'aria-current': on ? 'page' : null, onclick: () => { S.nav = false; } }, ...extra, h('span.grow1', {}, label));
  const inboxLink = link('#/inbox', 'Inbox', r.page === 'inbox', h('span.ico', {}, '✉'));
  if (S.me.unread) inboxLink.append(h('small.badge', { title: `${S.me.unread} unread` }, S.me.unread));
  const item = (p) => {
    const a = link(`#/p/${p.id}/${store.get('view', 'list')}`, p.name, r.page === 'p' && r.id === p.id, h('i.dot', { class: `c-${p.color}` }));
    if (p.open) a.append(h('small', { title: `${p.open} open tasks` }, p.open));
    // Drop a task on a project to move it there.
    const can = () => dragging && dragging.project_id !== p.id && !dragging.parent_id;
    a.addEventListener('dragover', (e) => { if (!can()) return; e.preventDefault(); clearDrop(); a.classList.add('dropinto'); });
    a.addEventListener('drop', (e) => { if (!can()) return; e.preventDefault(); const t0 = dragging; clearDrop(); moveTo(p, [t0.id]); });
    return a;
  };
  const favorites = allProjects().filter((p) => p.fav);
  const side = h('nav.side', { class: S.nav ? 'open' : '', 'data-scroll': 'side', 'aria-label': 'Main' },
    h('a.brand', { href: '#/home' }, h('img', { src: '/icon.svg', alt: '', width: 26, height: 26 }), 'TaskTracker'),
    link('#/home', 'Home', r.page === 'home', h('span.ico', {}, '⌂')),
    isGuest() ? inboxLink : [link(`#/tasks/${store.get('tasksView', 'list')}`, 'My tasks', r.page === 'tasks', h('span.ico', {}, '✓')),
    link('#/plan', 'Plan my week', r.page === 'plan', h('span.ico', {}, '◫')),
    inboxLink,
    link('#/all', 'All tasks', r.page === 'all', h('span.ico', {}, '▤')),
    link('#/projects', 'Projects', r.page === 'projects', h('span.ico', {}, '▥')),
    link('#/people', 'People', r.page === 'people', h('span.ico', {}, '☺')),
    link('#/report', 'Status report', r.page === 'report', h('span.ico', {}, '▦')),
    link('#/time', 'Time', r.page === 'time', h('span.ico', {}, '◷')),
    link('#/kb', 'Knowledge base', r.page === 'kb', h('span.ico', {}, '☰')),
    link('#/trash', 'Trash', r.page === 'trash', h('span.ico', {}, '♺'))],
    link('#/help', 'Help', r.page === 'help', h('span.ico', {}, '?')),
    S.me.user.is_admin ? link('#/admin', 'Site admin', r.page === 'admin', h('span.ico', {}, '⚙')) : null,
    S.me.timetracker.url && !isGuest() ? h('a.nav', { href: S.me.timetracker.url, target: '_blank', rel: 'noreferrer' }, h('span.ico', {}, '↗'), h('span.grow1', {}, 'TimeTracker')) : null,
    favorites.length ? h('section.team', {}, h('div.teamhead', {}, h('span', {}, '★ Favorites')), favorites.map(item)) : null,
    S.me.guest.length ? h('section.team', {}, h('div.teamhead', {}, h('span', {}, 'Shared with you')), S.me.guest.map((p) => link(`#/p/${p.id}/list`, p.name, r.page === 'p' && r.id === p.id, h('i.dot', { class: `c-${p.color}` })))) : null,
    S.me.teams.map((t) => {
      const live = t.projects.filter((p) => !p.archived), old = t.projects.filter((p) => p.archived);
      return h('section.team', {},
        h('div.teamhead', {}, h('a', { href: `#/team/${t.id}`, class: r.page === 'team' && Number(r.id) === t.id ? 'on' : '', title: 'Team members and settings', onclick: () => { S.nav = false; } }, t.name),
          h('button.icon', { title: `New project in ${t.name}`, 'aria-label': `New project in ${t.name}`, onclick: () => newProject(t) }, '+')),
        live.map(item),
        live.length ? null : h('p.hint', {}, 'No projects yet'),
        old.length ? h('details', {}, h('summary', {}, `Archived (${old.length})`), old.map(item)) : null);
    }));
  return h('div.shell', {},
    side, S.nav ? h('div.scrim', { onclick: () => { S.nav = false; render(); } }) : null,
    h('div.body', {}, topbar(), S.picking ? bulkBar() : null, h('div.stage', {}, main, S.task ? panel(S.task) : r.page === 'p' && S.ideas && S.data?.ideas ? ideasPanel(S.data.project, S.data.ideas) : null)));
}
// ---------- search ----------
const wordsOf = (q) => q.trim().split(/\s+/).filter(Boolean);
function marked(text, q) {
  const re = new RegExp(`(${wordsOf(q).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return text.split(re).map((x, i) => (i % 2 ? h('mark', {}, x) : x));
}
// One shape for every kind of result, used by the drop-down and the results page.
function searchGroups(f, q) {
  const inText = (text) => wordsOf(q).some((w) => (text || '').toLowerCase().includes(w.toLowerCase()));
  const toTask = (r, comment) => () => { S.showComment = comment; go(`#/p/${r.project_id}/list/${r.task_id || r.id}`); };
  const when = (r, who) => `${who ? `${who}, ` : ''}${ago(r.created)}`;
  return [
    { name: 'Projects', rows: f.projects.map((p) => ({ title: p.name, text: inText(p.part) ? p.part : '', color: p.color, where: p.archived ? 'Archived' : '', open: () => go(`#/p/${p.id}/${store.get('view', 'list')}`) })) },
    { name: 'Tasks', rows: f.tasks.map((t) => ({ title: t.title, color: t.project_color, done: t.completed, where: t.project, open: toTask(t) })) },
    { name: 'Comments', rows: f.comments.map((c) => ({ title: c.task, text: c.part, color: c.project_color, where: when(c, c.author), open: toTask(c, c.id) })) },
    { name: 'Knowledge base', rows: f.articles.map((a) => ({ title: a.title, text: a.part, color: a.project_color, where: a.project || `${a.team}, general`, open: () => go(`#/kb/${a.id}`) })) },
    { name: 'Messages', messages: f.messages, rows: f.messages.map((m) => ({ title: m.from_id === S.me.user.id ? `To ${m.recipient}` : `From ${m.sender}`, text: m.body.slice(0, 220), where: when(m), open: () => go(`#/search/${encodeURIComponent(q.trim())}`) })) },
    { name: 'Ideas', rows: f.ideas.map((i) => ({ title: i.part, color: i.project_color, where: when(i, i.author), open: () => { S.ideas = true; go(`#/p/${i.project_id}/list`); } })) },
    { name: 'Files', rows: f.files.map((x) => ({ title: x.name, text: `On ${x.task}`, color: x.project_color, where: when(x), open: toTask(x) })) },
  ];
}
function searchPage(r) {
  const groups = searchGroups(S.data, r.q).filter((g) => g.rows.length);
  return h('main.main.narrow', { 'data-scroll': `search${r.q}` }, h('div.head', {}, h('h1', {}, `Results for “${r.q}”`)),
    groups.length ? groups.map((g) => h('section.box', {}, h('h2', {}, g.name, h('small', {}, g.rows.length === 50 ? ' first 50' : ` ${g.rows.length}`)),
      g.messages ? g.messages.map(messageRow) : g.rows.map((x) => h('button.found', { onclick: x.open }, h('i.dot', { class: x.color ? `c-${x.color}` : 'nodot' }), h('span.grow1', {}, h('b', { class: x.done ? 'done' : '' }, marked(x.title, r.q)), x.text ? h('small', {}, marked(x.text, r.q)) : null), h('small', {}, x.where)))))
      : h('div.empty', {}, h('h2', {}, 'Nothing found'), h('p', {}, 'Every word has to match. Try fewer or shorter words.')));
}
let searchTimer;
function topbar() {
  const results = h('div.results', { hidden: true });
  const close = () => { results.hidden = true; };
  const all = (q) => { clearTimeout(searchTimer); close(); if (q.trim()) go(`#/search/${encodeURIComponent(q.trim())}`); };
  const run = async (q) => {
    if (!q.trim()) return close();
    const found = await api('GET', `/search?q=${encodeURIComponent(q)}`).catch(() => null);
    const box = $('[data-key=search]');
    if (!found || !box || box.value !== q || document.activeElement !== box) return; // typed on, or left
    const groups = searchGroups(found, q).filter((g) => g.rows.length);
    results.replaceChildren(...groups.flatMap((g) => [h('small.rhead', {}, g.name), ...g.rows.map((r) => h('button', { onmousedown: (e) => e.preventDefault(), onclick: () => { close(); box.value = ''; r.open(); } },
      h('i.dot', { class: r.color ? `c-${r.color}` : 'nodot' }), h('span.grow1', {}, h('span', { class: r.done ? 'done' : '' }, marked(r.title, q)), r.text ? h('small', {}, marked(r.text, q)) : null), h('small', {}, r.where)))]),
      groups.length ? h('button.seeall', { onmousedown: (e) => e.preventDefault(), onclick: () => all(q) }, 'See all results') : h('p.hint', {}, 'Nothing found'));
    results.hidden = false;
  };
  const u = S.me.user;
  return h('header.top', {},
    h('button.icon.menu', { 'aria-label': 'Open menu', onclick: () => { S.nav = !S.nav; render(); } }, '☰'),
    isGuest() ? h('span.grow1') : h('button.primary', { title: 'Add a task (press Q)', onclick: quickAdd }, '+ Add task'),
    isGuest() ? null : h('div.search', {}, h('input', {
      type: 'search', key: 'search', 'data-draft': '1', placeholder: 'Search everything', 'aria-label': 'Search everything', maxlength: '100',
      onkeydown: (e) => { if (e.key === 'Enter') { e.target.blur(); all(e.target.value); } if (e.key === 'Escape') { S.searchShut = true; close(); } },
      oninput: (e) => { S.searchShut = false; clearTimeout(searchTimer); searchTimer = setTimeout(() => run(e.target.value), 200); },
      onblur: () => { S.searchShut = false; setTimeout(close, 150); }, onfocus: (e) => { if (!S.searchShut) run(e.target.value); },
    }), results),
    timerChip(), h('button.avatar', { title: `${u.name}: account`, 'aria-label': 'Your account', onclick: account }, initials(u.name)));
}
function page(r) {
  if (S.data?.error) return h('main.main', {}, h('div.empty', {}, h('h1', {}, 'This page is not available'), h('p', {}, S.data.error), h('a.btn', { href: '#/home' }, 'Go to Home')));
  if (r.page === 'home' && isGuest()) return guestHome();
  return ({ projects: overviewPage, time: timePage, home: homePage, tasks: tasksPage, inbox: inboxPage, people: peoplePage, report: reportPage, trash: trashPage, all: allPage, plan: planPage, search: searchPage, kb: kbPage, help: helpPage, p: projectPage, team: teamPage, admin: adminPage }[r.page] || homePage)(r);
}

// ---------- task pieces ----------
// Custom fields arrive as a JSON list of the ones that are filled in.
const fieldsOf = (t) => JSON.parse(t.fields || '[]');
const sameFields = (a, b) => Object.keys(b).every((id) => String(a[id] ?? '') === String(b[id] ?? ''));
const fieldMap = (t, ids) => Object.fromEntries(ids.map((id) => [id, fieldsOf(t).find((f) => f.id === Number(id))?.value ?? null]));
// Puts back what rules did as well, without setting them off again.
async function putBack(t, body, ruled) {
  if (ruled?.section_id) await api('POST', `/tasks/${t.id}/move`, { section_id: ruled.section_id, undo: true });
  const all = { ...ruled?.was, ...body };
  if (ruled?.was?.fields || body.fields) all.fields = { ...ruled?.was?.fields, ...body.fields };
  return Object.keys(all).length ? api('PATCH', `/tasks/${t.id}`, { ...all, undo: true }) : { ok: true };
}
const ruleNote = (r) => (r.ruled ? ` A rule ran: ${r.ruled.ran[0]}${r.ruled.ran.length > 1 ? ` And ${r.ruled.ran.length - 1} more.` : ''}` : '');
const valueOf = (t, k) => (k === 'labels' ? JSON.parse(t.labels || '[]') : k === 'completed' ? !!t.completed : typeof t[k] === 'string' ? t[k].trim() : t[k] ?? null);
// say shows the change with an Undo button. Z undoes it either way.
async function patch(t, body, say) {
  const keys = Object.keys(body), was = Object.fromEntries(keys.map((k) => [k, k === 'fields' ? fieldMap(t, Object.keys(body.fields)) : valueOf(t, k)]));
  const r = await act(() => api('PATCH', `/tasks/${t.id}`, body));
  if (!r) return r;
  const done = 'completed' in body && (body.completed ? `Completed.${r.next ? ` The next one is due ${dayWord(r.next)}.` : ''}` : 'Marked as not done.'), note = ruleNote(r);
  canUndo({ what: `${done || say || 'Saved.'}${!done && say && note ? '.' : ''}${note}`, run: async () => {
    const { task } = await api('GET', `/tasks/${t.id}`);
    // Someone else may have changed it since. Labels are tidied by the server, so they are not compared.
    // Nor is what a rule changed.
    if (keys.some((k) => k !== 'labels' && !(k in (r.ruled?.was || {})) && (k === 'fields' ? !sameFields(fieldMap(task, Object.keys(body.fields)), body.fields) : valueOf(task, k) !== valueOf(body, k)))) throw new Error(`“${t.title}” was changed again since, so this was not undone.`);
    return putBack(t, was, r.ruled);
  } }, !!(done || say || note) && !r.warning);
  return r;
}
async function moveTask(t, body) {
  // Where it was: the section, and the task that came after it.
  const list = Array.isArray(S.data?.tasks) ? S.data.tasks.filter((x) => x.section_id === t.section_id) : [], next = list[list.findIndex((x) => x.id === t.id) + 1];
  const r = await act(() => api('POST', `/tasks/${t.id}/move`, body));
  if (r) canUndo({ what: r.ruled ? `Task moved.${ruleNote(r)}` : 'Task moved', run: async () => {
    const x = await api('POST', `/tasks/${t.id}/move`, { section_id: t.section_id, before_id: next?.id, undo: true });
    return r.ruled ? putBack(t, {}, { ...r.ruled, section_id: null }) : x;
  } }, !r.warning);
}
const tick = (t) => h('button.tick', {
  class: t.completed ? 'on' : '', role: 'checkbox', 'aria-checked': String(!!t.completed), 'aria-label': `Complete ${t.title}`,
  onclick: (e) => { e.stopPropagation(); e.currentTarget.classList.toggle('on'); patch(t, { completed: !t.completed }); },
}, '✓');
function person(t, teamId) {
  const members = teamOf(teamId)?.members || [];
  return h('label.who', { title: t.assignee || 'Assign', onclick: (e) => e.stopPropagation() },
    t.assignee ? h('span.avatar.small', {}, initials(t.assignee)) : h('span.avatar.small.none', {}, '+'),
    h('select', { 'aria-label': `Assignee for ${t.title}`, onchange: (e) => patch(t, { assignee_id: Number(e.target.value) || null }) },
      h('option', { value: '' }, 'No assignee'), members.map((m) => h('option', { value: String(m.id), selected: m.id === t.assignee_id }, m.name))));
}
function dueChip(t) {
  const late = t.due && !t.completed && t.due < today();
  const input = h('input', { type: 'date', value: t.due || '', tabindex: '-1', 'aria-label': `Due date for ${t.title}`, onclick: (e) => e.stopPropagation(), onchange: (e) => patch(t, { due: e.target.value || null }) });
  return h('span.due', { class: late ? 'late' : t.due === today() ? 'now' : '' },
    h('button', { title: 'Set due date', onclick: (e) => { e.stopPropagation(); try { input.showPicker(); } catch { input.focus(); } } }, t.due ? dueLabel(t.due) : 'Due date'), input);
}
const fieldText = (f) => (f.type === 'date' ? dueLabel(f.value) : f.type === 'number' ? Number(f.value).toLocaleString(undefined, { maximumFractionDigits: 6 }) : f.text);
const labelNames = (t) => [...new Set([...JSON.parse(t.labels || '[]'), ...JSON.parse(t.gh_labels || '[]')])];
function chips(t) {
  return [
    t.priority ? h('span.chip', { class: `pr-${t.priority}` }, t.priority[0].toUpperCase() + t.priority.slice(1)) : null,
    t.gh_number ? h('span.chip.gh', { title: t.gh_repo }, `${t.gh_pr ? 'PR' : 'Issue'} ${t.gh_number}`) : null,
    t.gh_work ? h('span.chip', { class: `work-${t.gh_work}`, title: 'A pull request mentions this issue' }, `PR ${t.gh_work}`) : null,
    fieldsOf(t).filter((f) => f.shown).map((f) => h('span.chip.cf', { title: f.name }, f.type === 'check' ? f.name : `${f.name}: ${fieldText(f)}`)),
    labelNames(t).slice(0, 4).map((l) => h('span.chip', {}, l)),
    t.repeat ? h('span.meta', {}, `↻ ${REPEAT.find(([v]) => v === t.repeat)[1]}`) : null,
    t.sub_estimate || t.estimate ? h('span.meta', { title: t.sub_estimate ? 'Estimate, added up from its subtasks' : 'Estimate' }, `~${hours(t.sub_estimate || t.estimate)}`) : null,
    t.tracked ? h('span.meta', { class: (t.sub_estimate || t.estimate) && t.tracked > (t.sub_estimate || t.estimate) ? 'late' : '', title: 'Time logged' }, `${hours(t.tracked)} logged`) : null,
    S.me.timer?.id === t.id ? h('span.chip.work-open', {}, 'Timer running') : null,
    t.waiting && !t.completed ? h('span.chip', { class: t.clash ? 'pr-high' : '', title: `Waiting on ${t.waiting} unfinished task${t.waiting > 1 ? 's' : ''}${t.clash ? ', and due to start before that is done' : ''}` }, t.clash ? 'Date clash' : 'Waiting') : null,
    t.subtasks ? h('span.meta', { title: 'Subtasks done' }, `${t.subtasks_done}/${t.subtasks} subtasks`) : null,
    t.files ? h('span.meta', {}, `${t.files} file${t.files > 1 ? 's' : ''}`) : null,
    t.comments ? h('span.meta', {}, `${t.comments} comment${t.comments > 1 ? 's' : ''}`) : null,
  ];
}
function taskRow(t, teamId, extra, drag, lead) {
  S2.rows.set(t.id, t);
  const open = (e) => { e.stopPropagation(); if (S.picking || ((e.ctrlKey || e.metaKey) && e.detail)) choose(t, e); else openTask(t); };
  const row = h('div.row', { class: `${t.completed ? 'isdone' : ''} ${route().task === t.id || S.picked.has(t.id) ? 'sel' : ''}`, onclick: open },
    lead, S.picking ? pickBox(t) : tick(t), h('button.title', { key: `row${t.id}`, onclick: open }, t.title),
    h('span.chips', {}, chips(t)), extra, dueChip(t), person(t, teamId));
  return drag ? draggable(row, t) : row;
}
function draggable(el, t, order = true) {
  el.draggable = true;
  el.addEventListener('dragstart', (e) => { dragging = t; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', t.title); el.classList.add('drag'); });
  el.addEventListener('dragend', () => { dragging = null; el.classList.remove('drag'); clearDrop(); });
  if (!order) return el;
  el.addEventListener('dragover', (e) => { if (!dragging) return; e.preventDefault(); e.stopPropagation(); clearDrop(); el.classList.add('dropbefore'); });
  el.addEventListener('drop', (e) => { if (!dragging) return; e.preventDefault(); e.stopPropagation(); drop(t.section_id, t.id); });
  return el;
}
const clearDrop = () => document.querySelectorAll('.dropbefore,.dropinto').forEach((e) => e.classList.remove('dropbefore', 'dropinto'));
function dropZone(el, sectionId) {
  el.addEventListener('dragover', (e) => { if (!dragging) return; e.preventDefault(); clearDrop(); el.classList.add('dropinto'); });
  el.addEventListener('drop', (e) => { if (!dragging) return; e.preventDefault(); drop(sectionId, null); });
  return el;
}
function drop(sectionId, beforeId) {
  const t = dragging; clearDrop();
  if (!t || t.id === beforeId) return;
  moveTask(t, { section_id: sectionId, before_id: beforeId });
}
// Type and press Enter, keep typing for the next one. Pasted lists become one task per line.
function adder(key, label, projectId, extra) {
  const add = (titles, input) => {
    if (!titles.length) return;
    input.value = '';
    act(async () => {
      try { return await api('POST', `/projects/${projectId}/tasks`, { titles, ...extra }); }
      catch (e) { const i = $(`[data-key="${key}"]`); if (i && !i.value) i.value = titles.join(' '); throw e; }
    }, titles.length > 1 ? `${titles.length} tasks added` : null);
  };
  return h('div.adder', {}, h('span.plus', {}, '+'), h('input', {
    key, 'data-draft': '1', placeholder: label, 'aria-label': label, maxlength: '500', autocomplete: 'off',
    onkeydown: (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); add(lines(e.target.value), e.target); } if (e.key === 'Escape') { e.target.value = ''; e.target.blur(); } },
    onpaste: (e) => { const l = lines(e.clipboardData.getData('text')); if (l.length > 1) { e.preventDefault(); add(l, e.target); } },
  }));
}
const doneToggle = () => h('label.check', {}, h('input', { type: 'checkbox', checked: S.showDone, onchange: (e) => { S.showDone = e.target.checked; store.set('done', S.showDone ? '1' : '0'); render(); } }), 'Show completed');

// ---------- home ----------
const taskList = (list, empty) => (list.length ? list.map((x) => taskRow(x, x.team_id, h('a.proj', { href: `#/p/${x.project_id}`, onclick: (e) => e.stopPropagation() }, h('i.dot', { class: `c-${x.project_color}` }), x.project))) : h('p.hint', {}, empty));
function homePage() {
  const { mine, projects, messages, activity, steps } = S.data, t = today(), open = mine.filter((x) => !x.completed);
  const late = open.filter((x) => x.due && x.due < t).length, weekAgo = new Date(Date.now() - 7 * 864e5).toISOString();
  const tile = (label, n, warn) => h('a.tile', { href: '#/tasks/list' }, h('span', {}, label), h('b', { class: warn ? 'warn' : '' }, n, warn ? h('small', {}, ' !') : null));
  const bar = (p) => {
    const pct = p.total ? Math.round((p.done / p.total) * 100) : 0, fill = h('i');
    fill.style.width = `${pct}%`;
    return h('a.progress', { href: `#/p/${p.id}/${store.get('view', 'list')}`, title: `${p.done} of ${p.total} tasks done` },
      h('span.pname', {}, h('i.dot', { class: `c-${p.color}` }), h('span.grow1', {}, p.name), p.overdue ? h('small.late', {}, `${p.overdue} overdue`) : null, h('small', {}, p.total ? `${p.done} of ${p.total} done` : 'No tasks')),
      h('span.meter', {}, fill));
  };
  const card = (title, href, more, ...kids) => h('section.box', {}, h('div.boxhead', {}, h('h2', {}, title), href ? h('a', { href }, more) : null), ...kids);
  return h('main.main', { 'data-scroll': 'home' },
    h('div.head', {}, h('h1', {}, 'Home'), h('small', {}, new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }))),
    steps ? checklist(steps) : null,
    h('div.tiles', {}, tile('My open tasks', open.length), tile('Overdue', late, late > 0), tile('Due today', open.filter((x) => x.due === t).length),
      tile('Due in the next 7 days', open.filter((x) => x.due > t && x.due <= shift(7)).length), tile('Completed in the last 7 days', mine.filter((x) => x.completed && x.completed > weekAgo).length)),
    h('div.dash', {},
      h('div', {},
        card('My next tasks', '#/tasks/list', 'All my tasks', taskList(open.slice(0, 8), 'Nothing is assigned to you.')),
        card('Recent activity', null, null, activity.length ? activity.map((a) => h('div.act', {}, h('a', { href: `#/p/${a.project_id}/list/${a.id}` }, a.title), h('small', {}, `${a.who ? `${a.who} ${a.what} this` : a.what === 'added' ? 'From GitHub' : a.what[0].toUpperCase() + a.what.slice(1)} in ${a.project}, ${ago(a.at)}`))) : h('p.hint', {}, 'Nothing yet.'))),
      h('div', {},
        card('Unread messages', '#/inbox', 'Open inbox', messages.length ? messages.map(messageRow) : h('p.hint', {}, 'No unread messages.')),
        card('Project progress', null, null, projects.length ? projects.map(bar) : h('p.hint', {}, 'No projects yet.')))));
}

// ---------- inbox ----------
const markRead = (m, read = true) => api('PATCH', `/messages/${m.id}`, { read });
function messageRow(m) {
  const sent = m.from_id === S.me.user.id, other = sent ? m.recipient : m.sender || 'TaskTracker';
  const auto = !['message', 'assigned'].includes(m.kind);
  const what = { rule: m.body, request: `New request from ${m.body}:`, ready: m.from_id ? 'Finished what this was waiting on. Ready to start:' : 'Ready to start, nothing is holding it up:', assigned: 'Assigned you a task:', comment: 'Commented on:', mention: 'Mentioned you in:', due: `Due ${dayWord(m.body)}:`, overdue: `Overdue, was due ${dayWord(m.body)}:`, report: 'Last week’s status report is ready:' }[m.kind];
  const seen = async () => { if (!sent && !m.read) await markRead(m).catch(() => {}); };
  return h('div.msg', { class: !sent && !m.read ? 'unread' : '' }, h('span.avatar.small', { class: m.from_id ? '' : 'none' }, m.from_id ? initials(other) : '!'),
    h('div.grow1', {},
      h('b', {}, sent ? `To ${other}` : other), h('small', {}, ago(m.created)),
      m.project_id && S.route.page !== 'p' ? h('a.proj', { href: `#/p/${m.project_id}/messages` }, h('i.dot', { class: `c-${m.project_color}` }), m.project) : null,
      what ? h('p', { class: m.kind === 'overdue' ? 'late' : '' }, what, m.kind === 'report' ? [' ', h('a', { href: `#/report/all/${m.body}`, onclick: () => { markRead(m).catch(() => {}); } }, `week of ${longDay(m.body)}`)] : m.task_id ? null : m.kind === 'assigned' ? h('b', {}, ` ${m.body}`) : ' a task you can no longer open') : null,
      m.kind === 'backup' ? h('p', {}, `The last off-server backup was ${dayWord(iso(new Date(m.body)))}. Check the computer that makes the copies.`) : null,
      m.quoted && m.kind === 'message' ? h('p.quoted', {}, m.quoted.length > 160 ? `${m.quoted.slice(0, 160)}…` : m.quoted) : null,
      m.kind === 'message' ? h('p', {}, m.body) : null,
      m.task_id ? h('a', { href: `#/p/${m.project_id}/list/${m.task_id}`, onclick: seen }, m.task) : null,
      (m.kind === 'comment' || m.kind === 'mention') && m.body ? h('p.quoted', {}, m.body.length > 300 ? `${m.body.slice(0, 300)}…` : m.body) : null,
      h('div.msgacts', {},
        sent || auto ? null : h('button.link', { onclick: () => compose({ reply: m }) }, 'Reply'),
        sent ? null : h('button.link', { onclick: () => act(() => markRead(m, !m.read)) }, m.read ? 'Mark unread' : 'Mark read'),
        h('button.link', { onclick: () => (auto ? act(() => api('DELETE', `/messages/${m.id}`)) : ask('Delete this message?', `It is removed for you. ${other} keeps their copy.`, 'Delete message', () => api('DELETE', `/messages/${m.id}`))) }, 'Delete'))));
}
async function compose({ reply, to, project, task } = {}) {
  const body = field('Message', { rows: 5, maxlength: 10000 });
  if (reply) {
    return dialog(`Reply to ${reply.sender}`, { body }, 'Send', async (v) => { await api('POST', '/messages', { ...v, reply_to: reply.id }); if (!reply.read) await markRead(reply); }, { done: 'Message sent' });
  }
  let people;
  if (project) people = teamOf(project.team_id).members.filter((m) => m.id !== S.me.user.id);
  else try { ({ people } = await api('GET', '/inbox')); } catch (e) { return toast(e.message, true); }
  if (!people.length) return toast('There is nobody else in your teams yet. Invite someone from the team page.', true);
  dialog(task ? `Message about “${task.title}”` : project ? `Message about ${project.name}` : 'New message', { to: choice('To', people.map((p) => [p.id, p.name]), to), body }, 'Send', (v) => api('POST', '/messages', { to: Number(v.to), body: v.body, project_id: project?.id, task_id: task?.id }), { done: 'Message sent' });
}
function inboxPage(r) {
  const sent = r.id === 'sent', list = sent ? S.data.sent : S.data.inbox;
  return h('main.main.narrow', { 'data-scroll': `inbox${sent}` },
    h('div.head', {}, h('h1', {}, 'Inbox'), h('div.tabs', {}, h('a', { href: '#/inbox', class: sent ? '' : 'on' }, 'Received'), h('a', { href: '#/inbox/sent', class: sent ? 'on' : '' }, 'Sent')), h('span.grow1'),
      S.me.unread && !sent ? h('button.btn', { onclick: () => act(() => api('POST', '/messages/read')) }, 'Mark all read') : null, isGuest() ? null : h('button.primary', { onclick: () => compose() }, 'New message')),
    list.length ? h('section.box', {}, list.map(messageRow)) : h('div.empty', {}, h('h2', {}, sent ? 'Nothing sent yet' : 'Your inbox is empty'), h('p', {}, sent ? 'Messages you send to teammates show up here.' : 'Messages, comments on your tasks, new assignments and due date reminders show up here.')));
}

// ---------- my tasks ----------
// Favorites are personal: each person stars their own.
function star(id, name) {
  const on = S.me.teams.some((t) => t.projects.some((p) => p.id === id && p.fav));
  return h('button.star', { class: on ? 'on' : '', 'aria-pressed': String(on), title: on ? 'Remove from favorites' : 'Add to favorites', 'aria-label': `Favorite ${name}`, onclick: (e) => { e.stopPropagation(); act(() => api('POST', `/projects/${id}/favorite`, { on: !on })); } }, on ? '★' : '☆');
}
const viewTabs = (base, views, on) => h('div.tabs', {}, views.map(([v, l]) => h('a', { href: `${base}/${v}`, class: on === v ? 'on' : '' }, l)));
function card(t, teamId, where) {
  S2.rows.set(t.id, t);
  const open = (e) => { e.stopPropagation(); if (S.picking || ((e.ctrlKey || e.metaKey) && e.detail)) choose(t, e); else openTask(t); };
  return h('div.card', { class: `${t.completed ? 'isdone' : ''} ${S.picked.has(t.id) ? 'sel' : ''}`, onclick: open },
    h('div.cardtop', {}, S.picking ? pickBox(t) : tick(t), h('button.title', { key: `row${t.id}`, onclick: open }, t.title)), where, h('span.chips', {}, chips(t)), h('div.cardfoot', {}, dueChip(t), person(t, teamId)));
}
// One column per section name, shared by every project that has it.
function tasksBoard(shown) {
  const names = new Map([['to do', 'To do'], ['in progress', 'In progress'], ['done', 'Done']]);
  for (const t of shown) if (!names.has(t.section.toLowerCase())) names.set(t.section.toLowerCase(), t.section);
  return h('div.cols', { 'data-scroll': 'mycols' }, [...names].map(([key, name]) => {
    const list = shown.filter((t) => t.section.toLowerCase() === key);
    const col = h('section.col', {}, h('div.sechead', {}, h('h2', {}, name, h('small', {}, list.length))), list.map((t) => {
      const c = card(t, t.team_id, h('span.proj', {}, star(t.project_id, t.project), h('i.dot', { class: `c-${t.project_color}` }), t.parent ? `${t.project}: ${t.parent}` : t.project));
      return t.parent_id ? c : draggable(c, t, false);
    }), list.length ? null : h('p.hint', {}, 'No tasks'));
    col.addEventListener('dragover', (e) => { if (!dragging) return; e.preventDefault(); clearDrop(); col.classList.add('dropinto'); });
    col.addEventListener('drop', (e) => { if (!dragging) return; e.preventDefault(); const t = dragging; clearDrop(); if (t.section.toLowerCase() !== key) moveTask(t, { section_name: name }); });
    return col;
  }));
}
function tasksPage(r) {
  store.set('tasksView', r.view);
  const head = h('div.head', {}, h('h1', {}, 'My tasks'), viewTabs('#/tasks', MY_VIEWS, r.view), h('span.grow1'), r.view === 'completed' ? null : [doneToggle(), filterButton(), r.view === 'calendar' ? null : selectButton()]);
  if (r.view === 'completed') return h('main.main', { 'data-scroll': 'minedone' }, head, completedList(S.data, 'Tasks assigned to you, or that you completed, show up here once they are done.'));
  const rows = S.data.filter((t) => hit(t, true)), bar = filterBar(S.data.filter((t) => S.showDone || !t.completed), true);
  if (r.view === 'calendar') return h('main.main', { 'data-scroll': 'minecal' }, head, bar, calendar(rows));
  const groups = dueGroups(rows);
  return h('main.main', { 'data-scroll': `mine${r.view}`, class: r.view },
    head, bar,
    r.view === 'board' ? tasksBoard(rows.filter((x) => S.showDone || !x.completed)) : groups.length ? groups
      : filtering(true) ? noMatch() : h('div.empty', {}, h('h2', {}, 'Nothing assigned to you'), h('p', {}, 'Tasks assigned to you in any project show up here, sorted by due date.'), h('button.btn', { onclick: quickAdd }, 'Add a task')));
}

// ---------- project ----------
function projectPage(r) {
  const { project: p, sections, tasks, extra } = S.data;
  if (p.role === 'guest') return guestPage();
  const plans = ['list', 'board', 'calendar', 'timeline'].includes(r.view);
  if (plans) store.set('view', r.view);
  const alive = (t) => S.showDone || !t.completed;
  // A task stays visible when only one of its subtasks matches the filter.
  const shown = tasks.filter((t) => alive(t) && (hit(t) || S.data.subtasks.some((s) => s.parent_id === t.id && alive(s) && hit(s))));
  const inSection = (s) => shown.filter((t) => t.section_id === s.id);
  const head = h('div.head', {}, h('i.dot.big', { class: `c-${p.color}` }), h('h1', {}, p.name), star(p.id, p.name), p.archived ? h('span.chip', {}, 'Archived') : null,
    viewTabs(`#/p/${p.id}`, VIEWS, r.view),
    h('span.grow1'), plans ? [doneToggle(), filterButton(), ['list', 'board'].includes(r.view) ? selectButton() : null] : null,
    S.data.ideas ? h('button.btn', { 'aria-pressed': String(S.ideas), class: S.ideas ? 'good' : '', onclick: () => { if (S.task) { S.ideas = true; go(taskHash(null)); } else { S.ideas = !S.ideas; render(); } store.set('ideas', S.ideas ? '1' : '0'); } }, `Ideas (${S.data.ideas.filter((i) => !i.task_id).length})`) : null, h('button.btn', { onclick: customize }, 'Fields and rules'),
    menu('More', [['Status report', `#/report/p${p.id}`], ['Move tasks here', () => bringTasks(p)], ['Import tasks from a file', () => importTasks(p)], p.role === 'admin' ? ['Share with a guest', () => shareDialog(p)] : null, ['Request form', () => formDialog(p)], ['Project settings', () => projectSettings(p)]]));
  const bar = p.gh_repo ? h('div.ghbar', { class: p.gh_error ? 'bad' : '' },
    h('a', { href: `https://github.com/${p.gh_repo}`, target: '_blank', rel: 'noreferrer' }, p.gh_repo),
    h('span', {}, p.gh_error || (p.gh_synced ? `Synced ${ago(p.gh_synced)}` : 'Not synced yet')),
    p.gh_code_error && !p.gh_error ? h('span.late', {}, p.gh_code_error) : null,
    h('button.link', { onclick: (e) => { e.target.disabled = true; e.target.textContent = 'Syncing…'; act(() => api('POST', `/projects/${p.id}/sync`)).then((x) => x && toast(x.added || x.updated ? `${x.added} added, ${x.updated} updated` : 'Already up to date')); } }, 'Sync now')) : null;
  const left = (s) => inSection(s).reduce((n, t) => n + workLeft(t), 0);
  const sums = (s) => S.data.fields.filter((f) => f.type === 'number' && f.shown).map((f) => {
    const all = inSection(s).map((t) => fieldsOf(t).find((x) => x.id === f.id)).filter(Boolean);
    return all.length ? h('small', { title: `Total ${f.name}` }, `${f.name}: ${fieldText({ type: 'number', value: all.reduce((n, x) => n + Number(x.value), 0) })}`) : null;
  });
  const secHead = (s, i) => h('div.sechead', {}, h('h2', {}, s.name, h('small', {}, inSection(s).length), left(s) ? h('small', { title: 'Estimated work left' }, `${hours(left(s))} left`) : null, sums(s)),
    h('button.icon', { 'aria-label': `Edit section ${s.name}`, title: 'Edit section', onclick: () => sectionDialog(s, i, sections) }, '⋯'));
  const addSection = h('button.btn.addsec', { onclick: () => dialog('Add section', { name: field('Section name', { maxlength: 80 }) }, 'Add section', (v) => api('POST', `/projects/${p.id}/sections`, v)) }, '+ Add section');
  return h('main.main', { 'data-scroll': `main${p.id}${r.view}`, class: r.view },
    head, p.description ? h('p.desc', {}, p.description) : null, bar, plans ? filterBar([...tasks, ...S.data.subtasks].filter(alive)) : null,
    r.view === 'timeline' ? timeline(p, sections, shown)
      : r.view === 'calendar' ? calendar([...tasks, ...S.data.subtasks].filter((t) => hit(t)), p)
      : r.view === 'completed' ? completedList(extra, 'Tasks show up here once they are completed.', p)
      : r.view === 'history' ? historyList(extra)
      : r.view === 'messages' ? [h('div.gbar', {}, h('button.primary', { onclick: () => compose({ project: p }) }, 'New message'), h('small', {}, 'Messages about this project that you sent or received. Only you and the other person can see them.')),
        extra.length ? h('section.box.narrowbox', {}, extra.map(messageRow)) : h('p.hint', {}, 'No messages about this project yet.')]
      : r.view === 'kb' ? [h('div.gbar', {}, h('a.primary', { href: `#/kb/new/${p.id}` }, 'New article'), h('a', { href: '#/kb' }, 'Open the full knowledge base')), articleList(extra, 'No articles for this project yet.')]
      : r.view === 'list'
      ? [sections.map((s, i) => dropZone(h('section.group', {}, secHead(s, i), inSection(s).map((t) => withSubtasks(t, p)), adder(`add${s.id}`, 'Add task…', p.id, { section_id: s.id })), s.id)), addSection]
      : h('div.cols', { 'data-scroll': `cols${p.id}` }, sections.map((s, i) => dropZone(h('section.col', {}, secHead(s, i),
        inSection(s).map((t) => draggable(card(t, p.team_id), t)),
        adder(`add${s.id}`, 'Add task…', p.id, { section_id: s.id })), s.id)), addSection));
}
function withSubtasks(t, p) {
  const open = S.open.has(t.id) || !hit(t), subs = S.data.subtasks.filter((s) => s.parent_id === t.id && (S.showDone || !s.completed));
  const label = `${open ? 'Hide' : 'Show'} subtasks of ${t.title}`;
  const toggle = h('button.twist', { class: `${open ? 'open' : ''} ${t.subtasks ? '' : 'faint'}`, title: t.subtasks ? 'Subtasks' : 'Add subtasks', 'aria-label': label, 'aria-expanded': String(open), onclick: (e) => { e.stopPropagation(); S.open[open ? 'delete' : 'add'](t.id); render(); } }, '›');
  return [taskRow(t, p.team_id, null, true, toggle), open ? h('div.subrows', {}, subs.map((s) => taskRow(s, p.team_id)), adder(`row${t.id}`, 'Add subtask…', p.id, { parent_id: t.id })) : null];
}

// ---------- moving tasks between projects ----------
const moveTo = (p, ids) => act(() => api('POST', `/projects/${p.id}/bring`, { task_ids: ids }), `${ids.length === 1 ? 'Task' : `${ids.length} tasks`} moved to ${p.name}`);
async function bringTasks(p) {
  let rows;
  try { rows = await api('GET', `/projects/${p.id}/movable`); } catch (e) { return toast(e.message, true); }
  const picked = new Set(), ok = h('button.primary', { disabled: true, onclick: () => { closeModal(); moveTo(p, [...picked]); } }, 'Move');
  const list = h('div.repos', {}), draw = (q = '') => list.replaceChildren(...rows.filter((t) => `${t.title} ${t.project}`.toLowerCase().includes(q.toLowerCase())).map((t) => h('label.line', {},
    h('input', { type: 'checkbox', checked: picked.has(t.id), onchange: (e) => { picked[e.target.checked ? 'add' : 'delete'](t.id); ok.disabled = !picked.size || picked.size > 200; ok.textContent = picked.size ? `Move ${picked.size}` : 'Move'; } }),
    h('div.grow1', {}, h('b', {}, t.title), h('small', {}, t.project)))));
  draw();
  modal(`Move tasks to ${p.name}`, h('p', {}, 'Open tasks from your team’s other projects. Subtasks, comments and files move with them, and tasks linked to GitHub stay linked to their issue.'),
    h('input', { type: 'search', placeholder: 'Filter by task or project', 'aria-label': 'Filter tasks', oninput: (e) => draw(e.target.value) }),
    rows.length ? list : h('p.hint', {}, 'There are no open tasks in other projects.'), h('div.actions', {}, ok, h('button.btn', { onclick: closeModal }, 'Cancel')));
}
function changeProject(t, team, value) {
  if (value !== 'new') return follow(() => api('POST', `/projects/${value}/bring`, { task_ids: [t.id] }), Number(value), t);
  newEmptyProject(team, async (id) => { await api('POST', `/projects/${id}/bring`, { task_ids: [t.id] }); history.replaceState(null, '', `#/p/${id}/list/${t.id}`); });
  refresh(); // put the menu back if the dialog is cancelled
}
// Keep the task open after it moves.
const follow = (fn, projectId, t) => act(async () => { const r = await fn(); if (route().page === 'p') history.replaceState(null, '', `#/p/${projectId}/${route().view}/${t.id}`); return r; }, 'Task moved');

// ---------- filters ----------
const FILTERS = ['who', 'priority', 'label', 'due'];
// My tasks are all yours, so the assignee part of a filter does not apply there.
const fieldFilters = () => Object.entries(S.filter).filter(([k, v]) => /^f\d+$/.test(k) && v);
const filtering = (mine) => fieldFilters().length > 0 || FILTERS.some((k) => S.filter[k] && !(mine && k === 'who'));
function hit(t, mine) {
  const { who, priority, label, due } = S.filter, t0 = today();
  if (who && !mine && !(who === 'me' ? t.assignee_id === S.me.user.id : who === 'none' ? !t.assignee_id : t.assignee_id === Number(who))) return false;
  if (priority && (priority === 'none' ? t.priority : t.priority !== priority)) return false;
  if (label && !labelNames(t).some((l) => l.toLowerCase() === label.toLowerCase())) return false;
  for (const [k, v] of fieldFilters()) { const has = fieldsOf(t).find((f) => f.id === Number(k.slice(1)))?.value; if (v === 'none' ? has : has !== v) return false; }
  return !due || (due === 'none' ? !t.due : due === 'late' ? t.due && t.due < t0 && !t.completed : due === 'today' ? t.due === t0 : t.due >= t0 && t.due <= shift(7));
}
const filterButton = () => h('button.btn', { 'aria-expanded': String(S.filterOpen || filtering()), class: filtering() ? 'good' : '', onclick: () => { if (S.filterOpen || filtering()) Object.assign(S, { filterOpen: false, filter: {} }); else S.filterOpen = true; render(); } }, S.filterOpen || filtering() ? 'Close filter' : 'Filter');
const noMatch = () => h('div.empty', {}, h('h2', {}, 'No matching tasks'), h('button.btn', { onclick: () => { S.filter = {}; render(); } }, 'Clear filter'));
function filterBar(all, mine, always) {
  if (!always && !S.filterOpen && !filtering()) return null;
  const same = (a, b) => FILTERS.every((k) => (a[k] || '') === (b[k] || '')), saved = S.me.filters.find((f) => same(f.query, S.filter));
  const pick = (key, name, options) => {
    const now = S.filter[key] || '';
    if (now && !options.some(([v]) => v === now)) options.push([now, key === 'who' ? 'Someone in another team' : now]);
    return h('select', { key: `filter${key}`, 'aria-label': name, class: now ? 'on' : '', onchange: (e) => { S.filter = { ...S.filter, [key]: e.target.value }; render(); } }, h('option', { value: '' }, name), options.map(([v, l]) => h('option', { value: v, selected: v === now }, l)));
  };
  const teams = S.route.page === 'p' ? [teamOf(S.data.project.team_id)] : S.me.teams;
  const people = [...new Map(teams.flatMap((t) => t.members).filter((m) => m.id !== S.me.user.id).map((m) => [String(m.id), m.name]))];
  const labels = [...new Map([...teams.flatMap((t) => t.labels), ...all.flatMap(labelNames)].map((l) => [l.toLowerCase(), l])).values()].sort((a, b) => a.localeCompare(b));
  const n = all.filter((t) => hit(t, mine)).length;
  return h('div.gbar.filterbar', {},
    mine ? null : pick('who', 'Any assignee', [['me', 'Me'], ['none', 'Nobody'], ...people]),
    pick('priority', 'Any priority', [['high', 'High'], ['medium', 'Medium'], ['low', 'Low'], ['none', 'No priority']]),
    pick('label', 'Any label', labels.map((l) => [l, l])),
    pick('due', 'Any due date', [['late', 'Overdue'], ['today', 'Due today'], ['week', 'Next 7 days'], ['none', 'No due date']]),
    S.route.page === 'p' ? S.data.fields.filter((f) => ['choice', 'check'].includes(f.type)).map((f) => pick(`f${f.id}`, `Any ${f.name}`, f.type === 'check' ? [['1', `${f.name}: yes`], ['none', `${f.name}: no`]] : [...f.options.map((o) => [o.id, o.name]), ['none', `No ${f.name}`]])) : null,
    S.me.filters.length ? h('select', { key: 'filtersaved', 'aria-label': 'Saved filters', onchange: (e) => { S.filter = { ...S.me.filters.find((f) => f.id === Number(e.target.value))?.query }; render(); } },
      h('option', { value: '' }, 'Saved filters'), S.me.filters.map((f) => h('option', { value: String(f.id), selected: f === saved }, f.name))) : null,
    filtering(mine) ? [h('small', {}, `${n} of ${all.length} tasks`), h('button.link', { onclick: () => { S.filter = {}; render(); } }, 'Clear'),
      fieldFilters().length ? null : saved ? h('button.link', { onclick: () => ask(`Delete the filter “${saved.name}”?`, 'Your tasks are not affected.', 'Delete filter', () => api('DELETE', `/filters/${saved.id}`)) }, 'Delete saved filter')
        : h('button.link', { onclick: () => dialog('Save filter', { name: field('Filter name', { maxlength: 60, placeholder: 'High priority this week' }) }, 'Save filter', (v) => api('POST', '/filters', { ...S.filter, ...v }), { done: 'Filter saved', note: h('p.hint', {}, 'Only you see it. You can use it in any project. Saving under a name you already use replaces that filter.') }) }, 'Save filter')] : null);
}
function dueGroups(rows) {
  const t = today(), week = shift(7), open = rows.filter((x) => !x.completed);
  return [
    ['Overdue', open.filter((x) => x.due && x.due < t)], ['Today', open.filter((x) => x.due === t)],
    ['Next 7 days', open.filter((x) => x.due > t && x.due <= week)], ['Later', open.filter((x) => x.due > week)],
    ['No due date', open.filter((x) => !x.due)], ['Recently completed', S.showDone ? rows.filter((x) => x.completed) : []],
  ].filter(([, l]) => l.length).map(([name, list]) => h('section.group', {}, h('h2', {}, name, h('small', {}, list.length)), taskList(list)));
}
function allPage() {
  const rows = S.data.filter((t) => hit(t)), groups = dueGroups(rows);
  return h('main.main', { 'data-scroll': 'all' }, h('div.head', {}, h('h1', {}, 'All tasks'), h('small', {}, 'Open tasks from every project you can see'), h('span.grow1'), selectButton()),
    filterBar(S.data, false, true), groups.length ? groups : S.data.length ? noMatch() : h('p.hint', {}, 'There are no open tasks.'));
}

// ---------- brainstorming ----------
function ideasPanel(p, ideas) {
  const key = `idea${p.id}`;
  const open = () => { S.newIdea = true; render(); $(`[data-key=${key}]`)?.focus(); };
  const save = (box) => {
    const body = box.value.trim();
    if (!body) return;
    box.value = '';
    act(async () => { try { return await api('POST', `/projects/${p.id}/ideas`, { body }); } catch (e) { const b = $(`[data-key=${key}]`); if (b && !b.value) b.value = body; throw e; } });
  };
  const box = S.newIdea ? h('textarea', { key, 'data-draft': '1', rows: 3, maxlength: '2000', placeholder: 'Type an idea and press Enter', 'aria-label': 'New idea',
    onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); save(e.target); } if (e.key === 'Escape') { e.stopPropagation(); S.newIdea = false; e.target.value = ''; render(); } } }) : null;
  const row = (i) => h('div.idea', { class: i.task_id ? 'used' : '' },
    h('p', {}, i.body),
    h('div.ideafoot', {},
      h('button.vote', { class: i.voted ? 'on' : '', 'aria-pressed': String(!!i.voted), 'aria-label': `Vote for this idea, ${i.votes} so far`, title: i.voters ? `Votes: ${i.voters}` : 'Vote for this idea', onclick: () => act(() => api('POST', `/ideas/${i.id}/vote`, { on: !i.voted })) }, `▲ ${i.votes}`),
      h('small.grow1', {}, `${i.author || 'Former member'}, ${ago(i.created)}`)),
    h('div.msgacts', {},
      i.task_id ? h('a', { href: `#/p/${p.id}/${S.route.view}/${i.task_id}` }, 'Open its task') : h('button.link', { onclick: () => act(() => api('POST', `/ideas/${i.id}/task`), 'Added to your tasks') }, 'Make it a task'),
      i.user_id === S.me.user.id ? h('button.link', { onclick: () => dialog('Edit idea', { body: field('Idea', { rows: 4, value: i.body, maxlength: 2000 }) }, 'Save', (v) => api('PATCH', `/ideas/${i.id}`, v)) }, 'Edit') : null,
      i.user_id === S.me.user.id || p.role === 'admin' ? h('button.link', { onclick: () => act(() => api('DELETE', `/ideas/${i.id}`)) }, 'Delete') : null));
  return h('aside.panel.ideas', { 'data-scroll': `ideas${p.id}`, 'aria-label': 'Brainstorming' },
    h('div.panelbar', {}, h('h2.grow1', {}, 'Brainstorming'), h('button.primary.plusbtn', { title: 'Add an idea', 'aria-label': 'Add an idea', onclick: open }, '+'),
      h('button.icon', { title: 'Hide', 'aria-label': 'Hide brainstorming', onclick: () => { S.ideas = false; store.set('ideas', '0'); render(); } }, '✕')),
    box ? [box, h('small', {}, 'Enter adds it. Shift+Enter starts a new line.')] : null,
    ideas.length ? ideas.map(row) : h('div.empty', {}, h('h2', {}, 'No ideas yet'), h('p', {}, 'Everyone in the team can add ideas here and vote for the ones they like.'), box ? null : h('button.btn', { onclick: open }, 'Add the first idea')));
}

// ---------- completed ----------
function completedList(rows, empty, p) {
  if (!rows.length) return h('div.empty', {}, h('h2', {}, 'Nothing completed yet'), h('p', {}, empty));
  const days = Map.groupBy(rows, (t) => iso(new Date(t.completed)));
  return [h('p.hint', {}, `${rows.length === 500 ? 'The latest 500' : rows.length} completed. Click the check mark to reopen a task.`), [...days].map(([day, list]) => h('section.group', {}, h('h2', {}, dueLabel(day), h('small', {}, list.length)), list.map((t) => h('div.row', { class: route().task === t.id ? 'sel' : '', onclick: () => openTask(t) },
    tick(t), h('button.title', { onclick: (e) => { e.stopPropagation(); openTask(t); } }, t.title), h('span.chips', {}, t.parent ? h('span.meta', {}, `Subtask of ${t.parent}`) : null, chips(t)),
    p ? null : h('a.proj', { href: `#/p/${t.project_id}/completed`, onclick: (e) => e.stopPropagation() }, h('i.dot', { class: `c-${t.project_color}` }), t.project),
    h('small', {}, `${t.closer ? `${t.closer}, ` : ''}${new Date(t.completed).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`)))))];
}

// ---------- calendar ----------
function calendar(all, p) {
  const tasks = all.filter((t) => S.showDone || !t.completed), [y, m] = (S.month || today().slice(0, 7)).split('-').map(Number);
  const first = new Date(y, m - 1, 1), step = (n) => () => { S.month = n ? iso(new Date(y, m - 1 + n, 1)).slice(0, 7) : null; render(); };
  const byDay = Map.groupBy(tasks.filter((t) => t.due), (t) => t.due), undated = tasks.filter((t) => !t.due).length;
  const chip = (t) => {
    const el = h('button.calitem', { class: `${t.completed ? 'isdone' : t.due < today() ? 'late' : ''}`, title: `${t.title}${t.project ? ` (${t.project})` : ''}${!t.completed && t.due < today() ? ', overdue' : ''}`, onclick: (e) => { e.stopPropagation(); closeModal(); openTask(t); } },
      t.project_color ? h('i.dot', { class: `c-${t.project_color}` }) : null, t.title);
    return draggable(el, t, false);
  };
  const cells = [];
  const weeks = Math.ceil((first.getDay() + new Date(y, m, 0).getDate()) / 7);
  for (let i = 0; i < weeks * 7; i++) {
    const date = new Date(y, m - 1, 1 - first.getDay() + i), day = iso(date), list = byDay.get(day) || [];
    const cell = h('div.day', { class: `${date.getMonth() === m - 1 ? '' : 'out'} ${day === today() ? 'today' : ''}` },
      h('div.dayhead', {}, h('span', {}, date.getDate()), h('button.icon', { title: 'Add a task due this day', 'aria-label': `Add a task due ${dueLabel(day)}`, onclick: () => quickAdd({ due: day }) }, '+')),
      list.slice(0, 4).map(chip), list.length > 4 ? h('button.link', { onclick: () => modal(dueLabel(day), h('div.daylist', {}, list.map(chip))) }, `${list.length - 4} more`) : null);
    cell.addEventListener('dragover', (e) => { if (!dragging) return; e.preventDefault(); clearDrop(); cell.classList.add('dropinto'); });
    cell.addEventListener('drop', (e) => { if (!dragging) return; e.preventDefault(); const t = dragging; clearDrop(); if (t.due !== day) patch(t, { due: day }, `Due ${dayWord(day)}`); });
    cells.push(cell);
  }
  return [h('div.gbar', {}, h('button.btn', { 'aria-label': 'Previous month', onclick: step(-1) }, '‹'), h('button.btn', { onclick: step(0) }, 'Today'), h('button.btn', { 'aria-label': 'Next month', onclick: step(1) }, '›'),
    h('h2', {}, first.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })), h('small', {}, `Drag a task to another day to change its due date.${undated ? ` ${undated} task${undated === 1 ? ' has' : 's have'} no due date.` : ''}`)),
    h('div.calwrap', { 'data-scroll': `cal${p ? p.id : ''}` }, h('div.cal', {}, ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => h('div.dow', {}, d)), cells))];
}

// ---------- plan my week ----------
const PLAN_FOR = [['open', 'My tasks and unassigned'], ['mine', 'Only my tasks'], ['all', 'Everyone’s tasks']];
// Moves a task to a day. A task with a start date keeps its length.
function planFor(t, day) {
  if ((t.due || '') === (day || '')) return;
  if (!day) return patch(t, { due: null, ...(t.start ? { start: null } : {}) }, 'Date cleared');
  const moved = t.start && t.due ? { start: dayIso(dayNo(t.start) + dayNo(day) - dayNo(t.due)) } : t.start > day ? { start: day } : {};
  return patch(t, { due: day, ...moved }, `Due ${dayWord(day)}`);
}
function planPage() {
  const who = PLAN_FOR.some(([v]) => v === store.get('planFor')) ? store.get('planFor') : 'open', me = S.me.user.id, t0 = today();
  const rows = S.data.filter((t) => who === 'all' || t.assignee_id === me || (who === 'open' && !t.assignee_id)), byId = new Map(rows.map((t) => [t.id, t]));
  const first = dayIso(dayNo(t0) + (S.planAt || 0) * 7), days = Array.from({ length: 7 }, (_, i) => dayIso(dayNo(first) + i));
  const label = (d) => (d === t0 ? 'Today' : d === shift(1) ? 'Tomorrow' : new Date(`${d}T12:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }));
  // Estimated subtasks count on their own day, or with their parent when they have none.
  const kids = Map.groupBy(rows.filter((t) => t.parent_id && !t.due && t.estimate), (t) => t.parent_id);
  const work = (t) => (t.sub_estimate ? (kids.get(t.id) || []).reduce((n, s) => n + s.estimate, 0) : t.estimate || 0);
  const perDay = (S.me.teams.flatMap((t) => t.members).find((m) => m.id === me)?.week || 2400) / 5;
  const item = (t) => {
    const el = h('div.pcard', { class: `${t.due && t.due < t0 ? 'late' : ''} ${route().task === t.id ? 'sel' : ''}`, onclick: () => openTask(t) },
      h('div.pline', {}, tick(t), h('button.title', { key: `row${t.id}`, onclick: (e) => { e.stopPropagation(); openTask(t); } }, t.title)),
      h('small.proj', {}, h('i.dot', { class: `c-${t.project_color}` }), t.parent ? `${t.parent}, ${t.project}` : t.project),
      h('div.pline', {}, h('select', { key: `plan${t.id}`, 'aria-label': `Day for ${t.title}`, onclick: (e) => e.stopPropagation(), onchange: (e) => planFor(t, e.target.value || null) },
        h('option', { value: '', selected: !t.due }, 'No date'), t.due && !days.includes(t.due) ? h('option', { value: t.due, selected: true }, label(t.due)) : null, days.map((d) => h('option', { value: d, selected: d === t.due }, label(d)))),
      h('span.grow1', {}, t.sub_estimate || t.estimate ? h('small', { title: 'Estimate' }, hours(t.sub_estimate || t.estimate)) : null), t.priority ? h('span.chip', { class: `pr-${t.priority}` }, t.priority[0].toUpperCase() + t.priority.slice(1)) : null, person(t, t.team_id)));
    return draggable(el, t, false);
  };
  const dropDay = (el, day) => {
    el.addEventListener('dragover', (e) => { if (!dragging) return; e.preventDefault(); clearDrop(); el.classList.add('dropinto'); });
    el.addEventListener('drop', (e) => { if (!dragging) return; e.preventDefault(); const t = dragging; clearDrop(); planFor(t, day); });
    return el;
  };
  const rank = { high: 0, medium: 1, low: 2 }, sorted = (l) => l.sort((a, b) => (rank[a.priority] ?? 3) - (rank[b.priority] ?? 3) || a.project.localeCompare(b.project) || a.pos - b.pos);
  // A subtask with no date goes along with its parent, so it only needs listing when the parent has no date of its own here.
  const undated = rows.filter((t) => !t.due && !(t.parent_id && byId.get(t.parent_id)?.due)), late = rows.filter((t) => t.due && t.due < t0);
  const projects = [...new Map(undated.map((t) => [t.project_id, t.project]))].sort((a, b) => a[1].localeCompare(b[1])), only = projects.some(([id]) => id === S.planProject) ? S.planProject : null;
  const shown = sorted(undated.filter((t) => !only || t.project_id === only));
  return h('main.main.plan', {},
    h('div.head', {}, h('h1', {}, 'Plan my week'), h('span.grow1'),
      h('select', { key: 'planfor', 'aria-label': 'Tasks to plan', onchange: (e) => { store.set('planFor', e.target.value); render(); } }, PLAN_FOR.map(([v, l]) => h('option', { value: v, selected: v === who }, l))),
      h('button.btn', { 'aria-label': 'Earlier days', disabled: !S.planAt, onclick: () => { S.planAt -= 1; render(); } }, '‹'), h('button.btn', { disabled: !S.planAt, onclick: () => { S.planAt = 0; render(); } }, 'Today'), h('button.btn', { 'aria-label': 'Later days', onclick: () => { S.planAt = (S.planAt || 0) + 1; render(); } }, '›')),
    h('p.hint', {}, 'Drag a task onto a day, or choose the day on the task. This sets its due date.'),
    h('div.plancols', {},
      dropDay(h('section.todo-plan', { 'data-scroll': 'planlist' },
        late.length ? [h('h2', {}, 'Overdue', h('small', {}, ` ${late.length}`)), sorted(late).map(item)] : null,
        h('h2', {}, 'No date', h('small', {}, ` ${shown.length}`)),
        projects.length > 1 ? h('select', { key: 'planproject', 'aria-label': 'Project', onchange: (e) => { S.planProject = Number(e.target.value) || null; render(); } }, h('option', { value: '' }, 'All projects'), projects.map(([id, n]) => h('option', { value: String(id), selected: id === only }, n))) : null,
        shown.length ? shown.map(item) : h('p.hint', {}, 'Every task here has a date.')), null),
      h('div.plandays', { 'data-scroll': 'plandays' }, days.map((d) => {
        const list = sorted(rows.filter((t) => t.due === d)), n = list.reduce((s, t) => s + work(t), 0), blank = list.filter((t) => !t.estimate && !t.sub_estimate).length, over = who !== 'all' && n > perDay;
        return dropDay(h('section.planday', { class: d === t0 ? 'today' : '' },
          h('div.dayhead', {}, h('h2', {}, label(d)), h('button.icon', { title: 'Add a task due this day', 'aria-label': `Add a task due ${label(d)}`, onclick: () => quickAdd({ due: d }) }, '+')),
          list.length ? h('small', { class: over ? 'late' : '' }, [n ? `${hours(n)}${who === 'all' ? '' : ` of ${hours(perDay)}`}` : null, over ? `${hours(n - perDay)} too much` : null, blank ? `${blank} without an estimate` : null].filter(Boolean).join(', ')) : null, list.map(item)), d);
      }))));
}

// ---------- weekly status report ----------
const STATUS = { on: 'On track', risk: 'At risk', off: 'Off track' };
const longDay = (d) => new Date(`${d}T12:00`).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
const reportTitle = (d) => `Status report, ${longDay(d.week)} to ${longDay(d.end)}`;
const hasNews = (p) => p.completed.length || p.late.length || p.next.length || p.status;
// Each list in the report: heading, rows, and what to say about a row.
const reportLists = (d, p) => [
  ['Completed', p.completed, (t) => t.closer || t.assignee || ''],
  [d.current ? 'Overdue' : 'Overdue at the end of the week', p.late, (t) => [t.assignee || 'nobody assigned', `was due ${dayWord(t.due)}`].join(', ')],
  [d.current ? `Coming up by ${dueLabel(d.upTo)}` : 'Due the week after', p.next, (t) => [t.assignee || 'nobody assigned', `due ${dayWord(t.due)}`].join(', ')],
];
const fullTitle = (t) => (t.parent ? `${t.parent}: ${t.title}` : t.title);
function reportText(d) {
  const out = [`# ${reportTitle(d)}`], quiet = d.projects.filter((p) => !hasNews(p));
  for (const p of d.projects.filter(hasNews)) {
    out.push('', `## ${p.name}${p.status?.status ? ` (${STATUS[p.status.status]})` : ''}`);
    if (d.current && p.total) out.push('', `${p.done} of ${p.total} tasks done`);
    if (p.status?.note) out.push('', p.status.note);
    for (const [name, rows, about] of reportLists(d, p)) if (rows.length) out.push('', `**${name} (${rows.length})**`, '', ...rows.map((t) => `- ${fullTitle(t)}${about(t) ? ` (${about(t)})` : ''}`));
  }
  if (quiet.length) out.push('', `Nothing to report: ${quiet.map((p) => p.name).join(', ')}`);
  return out.join('\n');
}
function reportPage(r) {
  const d = S.data, news = d.projects.filter(hasNews), quiet = d.projects.filter((p) => !hasNews(p)), count = (k) => d.projects.reduce((n, p) => n + p[k].length, 0);
  const to = (scope, week) => go(`#/report/${scope}${week ? `/${week}` : ''}`), step = (n) => dayIso(dayNo(d.week) + n * 7);
  const places = [['all', S.me.teams.length > 1 ? 'All teams' : 'All projects'], ...(S.me.teams.length > 1 ? S.me.teams.map((t) => [`t${t.id}`, t.name]) : []), ...allProjects().map((p) => [`p${p.id}`, p.name])];
  if (!places.some(([v]) => v === r.scope)) places.push([r.scope, d.projects[0]?.name || 'This report']);
  const teams = [...new Set(d.projects.map((p) => p.team_id))];
  const save = () => dialog('Save to the knowledge base', { title: field('Title', { value: `Status report: ${places.find(([v]) => v === r.scope)[1]}, week of ${longDay(d.week)}`, maxlength: 200 }) }, 'Save article', async (v) => {
    const a = await api('POST', `/teams/${teams[0]}/articles`, { ...v, body: reportText(d), project_id: r.scope[0] === 'p' ? Number(r.scope.slice(1)) : null });
    history.pushState(null, '', `#/kb/${a.id}`);
  }, { note: h('p.hint', {}, 'Keeps a copy as it is now. Everyone in the team can read it.'), done: 'Report saved' });
  const write = (p) => dialog(`Status of ${p.name}`, { status: choice('Status', [['', 'Not set'], ...Object.entries(STATUS)], p.status?.status || ''), note: field('Summary (optional)', { rows: 4, maxlength: 2000, value: p.status?.note || '', placeholder: 'What matters most this week?' }) }, 'Save', (v) => api('PUT', `/projects/${p.id}/status`, { ...v, week: d.week }), { note: h('p.hint', {}, `For the week of ${longDay(d.week)}. Everyone in the team sees it.`) });
  const tile = (label, n, warn) => h('div.tile', {}, h('span', {}, label), h('b', { class: warn ? 'warn' : '' }, n));
  return h('main.main.report', { 'data-scroll': `report${r.scope}${d.week}` },
    h('div.head', {}, h('h1', {}, 'Status report'), h('span.grow1'), h('button.btn', { onclick: () => copy(reportText(d), 'Report copied') }, 'Copy as text'), h('button.btn', { onclick: () => print() }, 'Print or save as PDF'),
      teams.length === 1 ? h('button.btn', { onclick: save }, 'Save to knowledge base') : null),
    h('div.gbar', {}, h('select', { key: 'reportscope', 'aria-label': 'Report on', onchange: (e) => to(e.target.value, d.current ? '' : d.week) }, places.map(([v, l]) => h('option', { value: v, selected: v === r.scope }, l))),
      h('button.btn', { 'aria-label': 'Previous week', onclick: () => to(r.scope, step(-1)) }, '‹'), h('button.btn', { disabled: d.current, onclick: () => to(r.scope) }, 'This week'), h('button.btn', { 'aria-label': 'Next week', disabled: d.current, onclick: () => to(r.scope, step(1)) }, '›')),
    h('h2.reportweek', {}, `${longDay(d.week)} to ${longDay(d.end)}`),
    d.current ? null : h('p.hint', {}, 'Shows the week as it ended, using the due dates tasks have now.'),
    h('div.tiles', {}, tile('Completed', count('completed')), tile('Overdue', count('late'), count('late') > 0), tile(d.current ? 'Coming up' : 'Due the week after', count('next'))),
    news.map((p) => h('section.box', {}, h('div.boxhead', {}, h('i.dot', { class: `c-${p.color}` }), h('h2', {}, h('a', { href: `#/p/${p.id}/list` }, p.name)), p.status?.status ? h('span.chip', { class: `st-${p.status.status}` }, STATUS[p.status.status]) : null,
      h('small.grow1', {}, d.current && p.total ? `${p.done} of ${p.total} tasks done` : ''), h('button.link', { onclick: () => write(p) }, p.status ? 'Edit status' : 'Add status')),
      p.status?.note ? h('p.note', {}, p.status.note, h('small', {}, ` ${p.status.author || 'Former member'}, ${ago(p.status.updated)}`)) : null,
      reportLists(d, p).map(([name, rows, about], i) => (rows.length ? [h('h3', { class: i === 1 ? 'late' : '' }, `${name} (${rows.length})`), h('ul.rlist', {}, rows.map((t) => h('li', {}, h('a', { href: `#/p/${p.id}/list/${t.id}` }, fullTitle(t)), about(t) ? h('small', {}, ` ${about(t)}`) : null)))] : null)))),
    quiet.length ? h('section.box', {}, h('h2', {}, 'Nothing to report'), quiet.map((p) => h('div.line', {}, h('i.dot', { class: `c-${p.color}` }), h('span.grow1', {}, p.name), h('button.link', { onclick: () => write(p) }, 'Add status')))) : null,
    d.projects.length ? null : h('p.hint', {}, 'There are no active projects.'));
}

// ---------- trash ----------
const KINDS = { task: 'Task', project: 'Project', article: 'Article', comment: 'Comment', file: 'File', idea: 'Idea', field: 'Field', rule: 'Rule', time: 'Time' };
function trashPage() {
  const restore = (x) => act(() => api('POST', `/trash/${x.id}/restore`)).then((r) => {
    if (!r) return;
    const to = r.kind === 'article' ? `#/kb/${r.id}` : r.task_id ? `#/p/${r.project_id}/list/${r.task_id}` : `#/p/${r.project_id}/list`;
    toast(`${KINDS[r.kind]} restored`, false, { label: 'Open', run: () => { if (r.kind === 'idea') S.ideas = true; go(to); } });
  });
  return h('main.main.narrow', { 'data-scroll': 'trash' }, h('div.head', {}, h('h1', {}, 'Trash')),
    h('p.hint', {}, 'Deleted items stay here for 30 days, then they are gone for good.'),
    S.data.length ? h('section.box', {}, S.data.map((x) => h('div.binned', {}, h('span.chip', {}, KINDS[x.kind]),
      h('span.grow1', {}, h('b', {}, x.name), h('small', {}, [x.place, S.me.teams.length > 1 ? x.team : null, `${x.place || S.me.teams.length > 1 ? 'd' : 'D'}eleted ${x.who ? `by ${x.who} ` : ''}${ago(x.deleted)}`, `${x.left} day${x.left === 1 ? '' : 's'} left`].filter(Boolean).join(', '))),
      h('button.btn', { 'aria-label': `Restore ${x.name}`, onclick: () => restore(x) }, 'Restore'),
      x.forever ? h('button.link.bad', { 'aria-label': `Delete ${x.name} forever`, onclick: () => ask('Delete forever?', `“${x.name}” and everything in it will be gone for good. This cannot be undone.`, 'Delete forever', () => api('DELETE', `/trash/${x.id}`)) }, 'Delete forever') : null)))
      : h('div.empty', {}, h('h2', {}, 'The trash is empty'), h('p', {}, 'Tasks, projects, articles, comments, files and ideas you delete show up here.')));
}

// ---------- people ----------
const weekHours = (r) => dialog(`Weekly hours for ${r.name}`, { week: field('Hours of project work in a normal week', { value: String(r.week / 60), maxlength: 10 }) }, 'Save', (v) => api('PATCH', `/people/${r.id}`, { week: minutes(v.week) }));
function peoplePage() {
  const t0 = today(), week = shift(7);
  const byHours = store.get('load', 'tasks') === 'hours', sum = (l) => (byHours ? l.reduce((n, t) => n + ownWork(t), 0) : l.length), show = (n) => (byHours ? hours(n) : n);
  const load = (tasks) => ({ tasks, all: sum(tasks), late: sum(tasks.filter((t) => t.due && t.due < t0)), soon: sum(tasks.filter((t) => t.due >= t0 && t.due <= week)) });
  const mode = (v, label) => h('button', { class: byHours === (v === 'hours') ? 'on' : '', 'aria-pressed': String(byHours === (v === 'hours')), onclick: () => { store.set('load', v); render(); } }, label);
  const team = (t) => {
    const mine = S.data.filter((x) => x.team_id === t.id), none = load(mine.filter((x) => !x.assignee_id));
    const rows = t.members.map((m) => ({ ...m, ...load(mine.filter((x) => x.assignee_id === m.id)) })).sort((a, b) => b.all - a.all || b.tasks.length - a.tasks.length);
    const max = Math.max(1, none.all, ...rows.map((r) => r.all));
    const line = (r) => {
      const n = r.tasks.length, rest = r.all - r.late - r.soon, blank = byHours ? r.tasks.filter((x) => !x.estimate && !x.sub_estimate).length : 0, over = byHours && r.id ? r.late + r.soon - r.week : 0, key = `who${t.id}-${r.id || 0}`, open = S.open.has(key);
      const seg = (count, cls) => { if (!count) return null; const i = h('i', { class: cls }); i.style.width = `${(count / max) * 100}%`; return i; };
      const text = [r.late ? `${show(r.late)} overdue` : null, r.soon ? `${show(r.soon)} due in 7 days` : null, rest ? `${show(rest)} later or undated` : null, blank ? `${blank} task${blank === 1 ? '' : 's'} without an estimate` : null].filter(Boolean).join(', ') || 'No open tasks';
      return h('div.person', {}, h('div.line', {},
        h('button.twist', { class: open ? 'open' : n ? '' : 'faint', 'aria-expanded': String(open), 'aria-label': `Tasks for ${r.name}`, onclick: () => { S.open[open ? 'delete' : 'add'](key); render(); } }, '›'),
        h('span.avatar.small', { class: r.id ? '' : 'none' }, r.id ? initials(r.name) : '?'), h('div.grow1', {}, h('b', {}, r.name), h('small', {}, r.id ? (r.role === 'admin' ? 'Team admin' : 'Member') : 'Nobody is working on these yet')),
        h('div.load', { title: text }, h('span.loadbar', {}, seg(r.late, 'l1'), seg(r.soon, 'l2'), seg(rest, 'l3')), h('small', {}, text),
          byHours && r.id ? h('small', { class: over > 0 ? 'late' : '' }, over > 0 ? `${hours(over)} more than a week of ${hours(r.week)}` : `Works ${hours(r.week)} a week`, r.id === S.me.user.id || t.role === 'admin' ? [' ', h('button.link', { 'aria-label': `Change weekly hours for ${r.name}`, onclick: () => weekHours(r) }, 'Change')] : null) : null),
        h('b.count', { title: byHours ? 'Estimated work left' : 'Open tasks' }, show(r.all)),
        r.id && r.id !== S.me.user.id ? h('button.link', { onclick: () => compose({ to: r.id }) }, 'Message') : h('span.link')),
      open ? h('div.subrows', {}, taskList(r.tasks, 'No open tasks.')) : null);
    };
    return h('section.box', {}, h('div.boxhead', {}, h('h2', {}, t.name), h('a', { href: `#/team/${t.id}` }, 'Team page')), rows.map(line), none.tasks.length ? line({ name: 'Unassigned', ...none }) : null);
  };
  return h('main.main', { 'data-scroll': 'people' }, h('div.head', {}, h('h1', {}, 'People'), h('div.tabs', {}, mode('tasks', 'Tasks'), mode('hours', 'Hours'))),
    h('div.gbar', {}, h('span.key', {}, h('i.l1'), 'Overdue'), h('span.key', {}, h('i.l2'), 'Due in the next 7 days'), h('span.key', {}, h('i.l3'), 'Later or no due date'), h('small', {}, byHours ? 'Estimated hours of open tasks in active projects.' : 'Open tasks, including subtasks, in active projects.')),
    S.me.teams.length ? S.me.teams.map(team) : h('p.hint', {}, 'You are not in a team yet.'));
}

// ---------- formatted text ----------
// A small, safe subset of Markdown. It builds nodes, so text can never turn into HTML.
function inline(s) {
  const out = []; let at = 0;
  for (const m of s.matchAll(/`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\(((?:https?:\/\/|mailto:|#\/)[^\s)]+)\)|https?:\/\/[^\s<>()]+[^\s<>().,;:!?]/g)) {
    out.push(s.slice(at, m.index)); at = m.index + m[0].length;
    const href = m[4] || m[0], away = /^https?:/.test(href) ? { target: '_blank', rel: 'noreferrer' } : {};
    out.push(m[1] ? h('code', {}, m[1]) : m[2] ? h('b', {}, m[2]) : h('a', { href, ...away }, m[3] || m[0]));
  }
  return [...out, s.slice(at)].filter(Boolean);
}
function formatted(src) {
  const box = h('div.prose'), L = src.split(/\r?\n/);
  const run = (i, re) => { const rows = []; while (i < L.length && re.test(L[i])) rows.push(L[i++].replace(re, '')); return rows; };
  for (let i = 0; i < L.length;) {
    const l = L[i], head = /^(#{1,3})\s+(.+)/.exec(l);
    if (!l.trim()) i++;
    else if (l.startsWith('```')) { const end = L.findIndex((x, n) => n > i && x.startsWith('```')), stop = end < 0 ? L.length : end; box.append(h('pre', {}, L.slice(i + 1, stop).join('\n'))); i = stop + 1; }
    else if (head) { box.append(h(['h2', 'h3', 'h4'][head[1].length - 1], {}, inline(head[2]))); i++; }
    else {
      const kind = [[/^\s*[-*]\s+/, 'ul'], [/^\s*\d+[.)]\s+/, 'ol'], [/^>\s?/, 'blockquote']].find(([re]) => re.test(l));
      if (kind) { const rows = run(i, kind[0]); box.append(h(kind[1], {}, kind[1] === 'blockquote' ? inline(rows.join(' ')) : rows.map((x) => h('li', {}, inline(x))))); i += rows.length; }
      else { const p = h('p', {}); let n = 0; while (i < L.length && L[i].trim() && (!n || !/^(#{1,3}\s|```|>|\s*[-*]\s|\s*\d+[.)]\s)/.test(L[i]))) { if (n++) p.append(h('br')); p.append(...inline(L[i++])); } box.append(p); }
    }
  }
  return box;
}

// ---------- knowledge base ----------
const articleList = (rows, empty) => (rows.length ? h('section.box.narrowbox', {}, rows.map((a) => h('a.article', { href: `#/kb/${a.id}` }, h('b', {}, a.title),
  h('span.snippet', {}, a.snippet.replace(/\[([^\]]+)\]\([^)\s]*\)/g, '$1').replace(/^\s*(#+|>|[-*]|```)\s*/gm, '').replace(/\*\*|`/g, '').replace(/\s+/g, ' ')),
  h('small', {}, a.project ? [h('i.dot', { class: `c-${a.project_color}` }), ` ${a.project}`] : `${a.team}, general`, `, updated ${ago(a.updated)}${a.editor ? ` by ${a.editor}` : ''}`)))) : h('p.hint', {}, empty));
let kbTimer;
function kbPage(r) {
  if (r.id === 'new' || r.mode === 'edit') return kbEditor(r);
  if (r.id) {
    const a = S.data;
    return h('main.main.narrow', { 'data-scroll': `kb${a.id}` }, h('p', {}, h('a', { href: '#/kb' }, 'Knowledge base'), a.project ? [' / ', h('a', { href: `#/p/${a.project_id}/kb` }, a.project)] : null),
      h('div.head', {}, h('h1', {}, a.title), h('span.grow1'), h('a.btn', { href: `#/kb/${a.id}/edit` }, 'Edit'),
        a.canDelete ? h('button.btn.bad', { onclick: () => act(async () => { const x = await api('DELETE', `/articles/${a.id}`); history.replaceState(null, '', '#/kb'); return x; }) }, 'Delete') : null),
      formatted(a.body), h('p.hint', {}, `Written by ${a.author || 'a former member'}. Updated ${ago(a.updated)}${a.editor ? ` by ${a.editor}` : ''}.`));
  }
  const projects = new Map(S.data.map((a) => (a.project_id ? [`p${a.project_id}`, a.project] : [`t${a.team_id}`, `${a.team}, general`])));
  if (S.kbp && !S.kbq && !projects.has(S.kbp)) S.kbp = '';
  const rows = S.data.filter((a) => !S.kbp || S.kbp === (a.project_id ? `p${a.project_id}` : `t${a.team_id}`));
  return h('main.main', { 'data-scroll': 'kb' }, h('div.head', {}, h('h1', {}, 'Knowledge base'), h('span.grow1'), h('a.primary', { href: '#/kb/new' }, 'New article')),
    h('div.gbar.filters', {}, h('input', { type: 'search', key: 'kbq', value: S.kbq, placeholder: 'Search articles', 'aria-label': 'Search articles', oninput: (e) => { S.kbq = e.target.value; clearTimeout(kbTimer); kbTimer = setTimeout(() => refresh().catch(() => {}), 250); } }),
      h('select', { key: 'kbp', 'aria-label': 'Project', onchange: (e) => { S.kbp = e.target.value; render(); } }, h('option', { value: '' }, 'All projects'), [...projects].map(([v, l]) => h('option', { value: v, selected: v === S.kbp }, l)))),
    articleList(rows, S.kbq || S.kbp ? 'No matching articles.' : 'No articles yet. Write down how things work, decisions, or steps people keep asking about.'));
}
function kbEditor(r) {
  const a = r.id === 'new' ? null : S.data, key = `tt.kb.${r.id}`;
  // Unsaved text survives leaving the page or reloading it.
  let draft = null;
  try { draft = JSON.parse(sessionStorage.getItem(key)); } catch { /* no draft */ }
  const was = draft || { title: a?.title || '', body: a?.body || '', version: a?.version, where: a ? (a.project_id ? `p${a.project_id}` : `t${a.team_id}`) : r.mode ? `p${r.mode}` : null };
  const places = S.me.teams.filter((t) => !a || t.id === a.team_id).flatMap((t) => [[`t${t.id}`, `${t.name}, general`], ...t.projects.filter((p) => !p.archived || p.id === a?.project_id).map((p) => [`p${p.id}`, p.name])]);
  const f = { title: field('Title', { value: was.title, maxlength: 200, key: 'kbtitle' }), where: choice('Belongs to', places, was.where), body: field('Text', { value: was.body, rows: 18, maxlength: 100000, key: 'kbbody' }) };
  const back = a ? `#/kb/${a.id}` : /^\d+$/.test(r.mode) ? `#/p/${r.mode}/kb` : '#/kb';
  const done = (hash) => { sessionStorage.removeItem(key); go(hash); };
  const box = form(f, a ? 'Save' : 'Publish article', async (v) => {
    const project = v.where[0] === 'p' ? Number(v.where.slice(1)) : null;
    const teamId = project ? S.me.teams.find((t) => t.projects.some((p) => p.id === project)).id : Number(v.where.slice(1));
    const body = { title: v.title, body: v.body, project_id: project, version: was.version };
    const saved = a ? await api('PATCH', `/articles/${a.id}`, body) : await api('POST', `/teams/${teamId}/articles`, body);
    done(`#/kb/${a ? a.id : saved.id}`);
  }, { note: draft ? h('p.hint', {}, 'Your unsaved text was restored.') : null });
  box.addEventListener('input', () => sessionStorage.setItem(key, JSON.stringify({ ...values(f), version: was.version })));
  $('.actions', box).append(h('button.btn', { type: 'button', onclick: () => done(back) }, 'Cancel'));
  return h('main.main.narrow', { 'data-editing': '1', 'data-scroll': 'kbedit' }, h('div.head', {}, h('h1', {}, a ? 'Edit article' : 'New article')), box,
    h('p.hint', {}, 'Formatting: # Heading, - list item, 1. numbered step, **bold**, `code`, [link text](https://address).'));
}

// ---------- help and onboarding ----------
const isLead = () => S.me.teams.some((t) => t.role === 'admin');
function helpPage(r) {
  const topics = HELP.filter((t) => !t.admin || isLead()), now = topics.find((t) => t.id === r.id) || topics[0];
  return h('main.main', { 'data-scroll': `help${now.id}` }, h('div.head', {}, h('h1', {}, 'Help'), h('span.grow1'), isGuest() ? null : h('button.btn', { onclick: tour }, 'Take the tour')),
    h('div.help', {}, h('nav.toc', { 'aria-label': 'Help topics' }, topics.map((t) => h('a', { href: `#/help/${t.id}`, class: t === now ? 'on' : '', 'aria-current': t === now ? 'page' : null }, t.title))), h('article', {}, h('h2.helptitle', {}, now.title), formatted(now.body))));
}
function tour() {
  const steps = [
    [`Welcome to TaskTracker, ${S.me.user.name.split(' ')[0]}`, 'TaskTracker keeps your team’s projects, tasks and know-how in one place. This takes about a minute.'],
    ['Start from Home', '**Home** shows what is due, what changed and any new messages. **My tasks** has everything assigned to you, as a list, a board or a calendar.'],
    ['Work in projects', 'Projects are in the menu on the left. Open one to see its tasks as a **List**, **Board**, **Calendar** or **Timeline**. Click ☆ beside a project’s name to keep it at the top of the menu.'],
    ['Add tasks quickly', 'Type in **Add task…** and press Enter, then keep typing for the next one. Press **Q** anywhere to add a task to any project. Click a task to set its dates, add subtasks, attach files or comment.'],
    ['Work together', 'Your **Inbox** has messages from teammates and tells you when you are assigned a task. **People** shows how busy everyone is, and the **Knowledge base** holds your team’s notes and guides.'],
    ['You are ready', isLead() ? 'You are a team admin, so you can also invite people and connect GitHub: click your team’s name in the menu. Home has a short checklist to get going.' : 'Home has a short checklist to get you going, and **Help** in the menu explains everything in more detail.'],
  ];
  if (!S.me.user.toured) { S.me.user.toured = 'now'; api('POST', '/me/onboarding', { toured: true }).catch(() => {}); }
  const show = (i) => {
    const [title, text] = steps[i], last = i === steps.length - 1;
    const next = h('button.primary', { onclick: () => (last ? closeModal() : show(i + 1)) }, last ? 'Get started' : 'Next');
    modal(title, formatted(text), h('div.actions', {}, next, i ? h('button.btn', { onclick: () => show(i - 1) }, 'Back') : h('button.btn', { onclick: closeModal }, 'Skip'), h('span.grow1'), h('small', {}, `${i + 1} of ${steps.length}`)));
    next.focus();
  };
  show(0);
}
function checklist(done) {
  const lead = S.me.teams.find((t) => t.role === 'admin'), teamHash = lead ? `#/team/${lead.id}` : '#/home';
  const items = [
    lead && [done.project, 'Create a project', () => newProject(lead)], lead && [done.teammate, 'Invite a teammate', () => invite(lead)], lead && [done.github, 'Connect GitHub (optional)', () => go(teamHash)],
    [done.task, 'Add your first task', quickAdd], [done.favorite, 'Star a project to keep it handy', () => (allProjects()[0] ? go(`#/p/${allProjects()[0].id}/list`) : toast('There are no projects yet.'))],
    !lead && [done.message, 'Send a teammate a message', () => compose()], [false, 'Read how everything works', () => go('#/help')],
  ].filter(Boolean);
  return h('section.box.start', {}, h('div.boxhead', {}, h('h2', {}, 'Getting started'), h('button.link', { onclick: () => act(() => api('POST', '/me/onboarding', { onboarded: true })) }, 'Hide this')),
    items.map(([ok, label, run]) => h('div.todo', { class: ok ? 'isdone' : '' }, h('span.mark', { 'aria-hidden': 'true' }, ok ? '✓' : ''), ok ? h('span.title', {}, label, h('span.offscreen', {}, ' (done)')) : h('button.link', { onclick: () => run() }, label))));
}

// ---------- timeline (a Gantt chart) ----------
const dayNo = (s) => Date.parse(s) / 864e5, dayIso = (n) => new Date(n * 864e5).toISOString().slice(0, 10);
const ZOOM = { days: 34, weeks: 14, months: 5 };
const tip = h('div.tip', { hidden: true });
document.body.append(tip);
const hideTip = () => { tip.hidden = true; };
function showTip(e, text) {
  tip.textContent = text; tip.hidden = false;
  tip.style.left = `${Math.min(e.clientX + 12, innerWidth - tip.offsetWidth - 8)}px`; tip.style.top = `${e.clientY + 18}px`;
}
// Arrows from each task to the ones waiting on it. Measured from the bars, so this runs once they are on the page.
function drawArrows() {
  const sheet = $('.sheet');
  $('.arrows')?.remove();
  if (!sheet || !S.data?.needs?.length) return;
  const svg = (tag, props, ...kids) => { const el = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(props)) el.setAttribute(k, v); el.append(...kids); return el; };
  const o = sheet.getBoundingClientRect(), all = new Map([...S.data.tasks, ...S.data.subtasks].map((t) => [t.id, t])), done = { has: (id) => all.get(id)?.completed }, w = (ZOOM[S.zoom] || ZOOM.weeks), lines = [];
  const bar = (id) => $(`[data-bar="${id}"]`);
  const box = (id) => { const r = bar(id)?.getBoundingClientRect(); return r && { l: r.left - o.left, r: r.right - o.left, y: r.top - o.top + r.height / 2 }; };
  for (const { task_id: to, needs_id: from } of S.data.needs) {
    const a = box(from), b = box(to);
    if (!a || !b) continue;
    // Starting on the day the other task is due is fine, so allow one day of overlap. Read from the bars, to follow a drag.
    const [x, y] = [bar(from).style, bar(to).style].map((s) => [parseFloat(s.left), parseFloat(s.width)]);
    const clash = x[0] + x[1] - y[0] > w + 0.5 && all.get(from)?.due && !done.has(from) && !done.has(to), mid = (b.y > a.y ? 1 : -1) * 17;
    const path = b.l - a.r >= 16 ? `M${a.r} ${a.y}H${b.l - 10}V${b.y}H${b.l - 2}` : `M${a.r} ${a.y}h8V${a.y + mid}H${b.l - 10}V${b.y}H${b.l - 2}`;
    lines.push(svg('g', { class: clash ? 'clash' : done.has(from) ? 'past' : '' }, svg('path', { d: path }), svg('path', { class: 'head', d: `M${b.l} ${b.y}l-7 -4v8z` })));
  }
  sheet.append(svg('svg', { class: 'arrows', width: sheet.offsetWidth, height: sheet.offsetHeight, 'aria-hidden': 'true' }, ...lines));
}
function timeline(p, sections, shown) {
  const w = ZOOM[S.zoom] || ZOOM.weeks, now = dayNo(today());
  const kids = (t) => S.data.subtasks.filter((s) => s.parent_id === t.id && (S.showDone || !s.completed));
  const span = (t) => (t.start || t.due ? [dayNo(t.start || t.due), dayNo(t.due || t.start)] : null);
  const all = shown.flatMap((t) => [t, ...kids(t)]).map(span).filter(Boolean).flat();
  const from = Math.max(now - 730, Math.min(now, ...all) - 7), to = Math.min(now + 1095, Math.max(now + 56, ...all) + 14);
  const place = (el, a, b) => { el.style.left = `${(a - from) * w}px`; el.style.width = `${(b - a + 1) * w}px`; return el; };
  const when = (a, b) => (a === b ? dueLabel(dayIso(a)) : `${dueLabel(dayIso(a))} to ${dueLabel(dayIso(b))}`);

  const months = [], ticks = [];
  for (let d = from; d <= to; d++) {
    const date = new Date(d * 864e5), first = date.getUTCDate() === 1;
    if (first || d === from) {
      const end = Math.min(to, Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / 864e5 - 1);
      months.push(place(h('span', {}, (end - d) * w > 70 ? h('b', {}, date.toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' })) : ''), d, end));
    }
    if (S.zoom === 'days' || (S.zoom !== 'months' && date.getUTCDay() === 1)) ticks.push(place(h('span', { class: d === now ? 'now' : '' }, date.getUTCDate()), d, S.zoom === 'days' ? d : d + 2));
  }
  const line = (t, sub) => {
    const s = span(t), late = !t.completed && t.due && t.due < today();
    const track = h('div.track', {});
    if (s) {
      const bar = place(h('div.bar', { class: `${t.completed ? 'isdone' : ''} ${late ? 'late' : ''} ${sub ? 'sub' : ''}`, role: 'button', tabindex: 0, 'data-bar': t.id, 'aria-label': `${t.title}, ${when(...s)}${late ? ', overdue' : ''}${t.clash ? ', date clash' : ''}` }, h('i.fill'), h('i.edge.l'), h('i.edge.r')), ...s);
      if (t.subtasks && !t.completed) $('.fill', bar).style.width = `${(t.subtasks_done / t.subtasks) * 100}%`;
      dragBar(bar, t, s);
      track.append(bar);
    } else {
      track.classList.add('blank');
      track.title = 'Click a day to schedule this task';
      track.addEventListener('click', (e) => { const d = from + Math.floor((e.clientX - track.getBoundingClientRect().left) / w); patch(t, { start: dayIso(d), due: dayIso(d + 2) }, 'Task scheduled'); });
    }
    return h('div.gline', { class: sub ? 'sub' : '' }, h('div.glabel', {}, tick(t), h('button.title', { title: t.title, onclick: () => openTask(t) }, t.title), h('small', { class: late || t.clash ? 'late' : '' }, s ? (late ? 'Overdue' : t.clash ? 'Date clash' : '') : 'No dates')), track);
  };
  // Drag the middle to move a task, or an end to change its start or due date.
  function dragBar(bar, t, [a0, b0]) {
    const info = (a, b) => `${t.title}: ${when(a, b)}${t.completed ? ', completed' : ''}${t.subtasks ? `, ${t.subtasks_done} of ${t.subtasks} subtasks done` : ''}`;
    let x0 = null, mode, a = a0, b = b0;
    bar.addEventListener('pointerdown', (e) => { if (e.button) return; x0 = e.clientX; mode = e.target.classList.contains('l') ? 'l' : e.target.classList.contains('r') ? 'r' : 'm'; bar.setPointerCapture(e.pointerId); });
    bar.addEventListener('pointermove', (e) => {
      if (x0 !== null) {
        const d = Math.round((e.clientX - x0) / w);
        a = mode === 'r' ? a0 : mode === 'l' ? Math.min(a0 + d, b0) : a0 + d; b = mode === 'l' ? b0 : mode === 'r' ? Math.max(b0 + d, a0) : b0 + d;
        place(bar, a, b); drawArrows();
      }
      showTip(e, info(a, b));
    });
    bar.addEventListener('pointerleave', () => { if (x0 === null) hideTip(); });
    bar.addEventListener('pointercancel', () => { x0 = null; a = a0; b = b0; place(bar, a, b); drawArrows(); hideTip(); });
    bar.addEventListener('pointerup', () => {
      if (x0 === null) return;
      x0 = null; hideTip();
      if (a === a0 && b === b0) return openTask(t);
      // A task with only a due date keeps just that, unless an end was stretched.
      patch(t, a === b && !t.start ? { due: dayIso(b) } : { start: dayIso(a), due: dayIso(b) }, 'Dates changed');
    });
    bar.addEventListener('keydown', (e) => { if (e.key === 'Enter') openTask(t); });
  }
  const sheet = h('div.sheet', {}, h('div.ghead', {}, h('div.glabel', {}, 'Task'), h('div.track', {}, h('div.gmonths', {}, months), h('div.gticks', {}, ticks))),
    sections.map((s) => { const list = shown.filter((t) => t.section_id === s.id); return list.length ? [h('div.gline.gsec', {}, h('div.glabel', {}, h('b', {}, s.name)), h('div.track')), list.map((t) => [line(t), kids(t).map((k) => line(k, true))])] : null; }));
  const width = (to - from + 1) * w;
  for (const t of sheet.querySelectorAll('.track')) t.style.width = `${width}px`;
  sheet.style.setProperty('--week', `${w * 7}px`);
  // Week lines fall on Mondays. Day 0 of the calendar was a Thursday.
  sheet.style.setProperty('--shift', `${((4 - from) % 7) * w}px`);
  sheet.style.setProperty('--today', `${(now - from + 0.5) * w}px`);
  return [h('div.gbar', {}, h('div.tabs', {}, Object.keys(ZOOM).map((z) => h('button', { class: S.zoom === z ? 'on' : '', onclick: () => { S.zoom = z; store.set('zoom', z); render(); } }, z[0].toUpperCase() + z.slice(1)))), h('small', {}, 'Drag a bar to move it, or its ends to change the dates. Click an empty row to schedule that task. Arrows run from a task to the ones waiting on it; red means the dates clash.')),
    shown.length ? h('div.chart', { 'data-scroll': `time${p.id}${S.zoom}`, 'data-today': String((now - from) * w) }, sheet) : h('div.empty', {}, h('h2', {}, 'No tasks to chart'), h('p', {}, 'Add tasks in the List view, then give them start and due dates.'))];
}
function sectionDialog(s, i, all) {
  const move = (n) => ({ label: n < 0 ? 'Move earlier' : 'Move later', off: n < 0 ? i === 0 : i === all.length - 1, run: () => api('PATCH', `/sections/${s.id}`, { move: n }) });
  dialog('Edit section', { name: field('Section name', { value: s.name, maxlength: 80 }) }, 'Save', (v) => api('PATCH', `/sections/${s.id}`, v), {
    extra: [move(-1), move(1), { label: 'Delete section', bad: true, off: all.length < 2, confirm: `Delete “${s.name}”? Its tasks move to the first remaining section.`, run: () => api('DELETE', `/sections/${s.id}`) }],
  });
}

// ---------- task panel ----------
// Splits a comment so the people mentioned in it stand out.
function withMentions(body, at) {
  const out = []; let rest = body;
  for (const m of at) { const i = rest.indexOf(m); if (i < 0) continue; out.push(rest.slice(0, i), h('b.at', {}, m)); rest = rest.slice(i + m.length); }
  return [...out, rest];
}
// Suggests teammates while typing @ in a text box.
function mentionMenu(box, members) {
  const menu = h('div.results.atmenu', { hidden: true, role: 'listbox', 'aria-label': 'Teammates' });
  let hits = [], on = 0, typed = null;
  const close = () => { menu.hidden = true; box.removeAttribute('aria-activedescendant'); };
  const pick = (m) => {
    const end = box.selectionStart, start = end - typed.length - 1;
    box.setRangeText(`@${m.name} `, start, end, 'end'); close(); box.dispatchEvent(new Event('input')); box.focus();
  };
  const draw = () => {
    menu.replaceChildren(...hits.map((m, i) => h('button', { type: 'button', id: `at${m.id}`, role: 'option', 'aria-selected': String(i === on), class: i === on ? 'on' : '', onmousedown: (e) => e.preventDefault(), onclick: () => pick(m) }, h('span.avatar.small', {}, initials(m.name)), m.name)));
    menu.hidden = false; box.setAttribute('aria-activedescendant', `at${hits[on].id}`);
  };
  box.addEventListener('input', () => {
    typed = /(?:^|[^\p{L}\p{N}._-])@([^@\n]{0,40})$/u.exec(box.value.slice(0, box.selectionStart))?.[1] ?? null;
    const q = typed?.toLowerCase();
    hits = typed === null ? [] : members.filter((m) => m.name.toLowerCase().startsWith(q) || m.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(q))).slice(0, 6);
    on = 0;
    if (hits.length) draw(); else close();
  });
  box.addEventListener('keydown', (e) => {
    if (menu.hidden || e.ctrlKey || e.metaKey) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { on = (on + (e.key === 'ArrowDown' ? 1 : hits.length - 1)) % hits.length; draw(); }
    else if (e.key === 'Enter' || e.key === 'Tab') pick(hits[on]);
    else if (e.key === 'Escape') { close(); e.stopPropagation(); } else return;
    e.preventDefault();
  });
  box.addEventListener('blur', () => setTimeout(close, 150));
  return h('div.atbox', {}, box, menu);
}
function fieldInput(t, f) {
  const now = fieldsOf(t).find((x) => x.id === f.id)?.value ?? '', key = `t${t.id}f${f.id}`, set = (v) => { if (String(v ?? '') !== now) patch(t, { fields: { [f.id]: v || null } }); };
  const typed = (props) => h('input', { key, value: now, onkeydown: (e) => { if (e.key === 'Enter') e.target.blur(); }, ...props });
  return h('label.prop', {}, h('span', {}, f.name),
    f.type === 'choice' ? h('select', { key, onchange: (e) => set(e.target.value) }, h('option', { value: '' }, 'Not set'), f.options.map((o) => h('option', { value: o.id, selected: o.id === now }, o.name)))
      : f.type === 'check' ? h('input', { type: 'checkbox', key, checked: now === '1', onchange: (e) => set(e.target.checked ? '1' : null) })
        : f.type === 'date' ? typed({ type: 'date', onchange: (e) => set(e.target.value) })
          : typed({ 'data-draft': '1', type: f.type === 'number' ? 'number' : 'text', step: 'any', maxlength: '500', placeholder: 'Not set', onchange: (e) => { if (e.target.validity.badInput) { toast(`${f.name} must be a number.`, true); e.target.value = now; } else set(e.target.value.trim()); } }));
}
// Pull requests and commits on GitHub that mention this task's issue.
function codeList(t, links) {
  if (!t.gh_number) return null;
  return [h('h3', {}, 'Pull requests and commits'), links.length ? links.map((x) => h('div.code', {},
    x.kind === 'pr' ? h('span.chip', { class: `work-${x.state}` }, `PR ${x.state}`) : h('span.chip', {}, x.ref.slice(0, 7)),
    h('span.grow1', {}, h('a', { href: /^https:\/\//.test(x.url) ? x.url : '#', target: '_blank', rel: 'noreferrer' }, x.kind === 'pr' ? `${x.title} (${x.ref})` : x.title), h('small', {}, [x.author, ago(x.at)].filter(Boolean).join(', ')))))
    : h('p.hint', {}, `None yet. Mention #${t.gh_number} in a commit or pull request to see it here.`)];
}
// What this task waits on, and what waits on it.
function needsEditor(t, needs, neededBy) {
  const link = (x, remove) => h('div.need', { class: x.completed ? 'isdone' : '' }, h('span.mark', { 'aria-hidden': 'true' }, x.completed ? '✓' : ''),
    h('button.title', { onclick: () => go(x.project_id === t.project_id ? taskHash(x.id) : `#/p/${x.project_id}/list/${x.id}`) }, x.title, h('span.offscreen', {}, x.completed ? ' (done)' : '')),
    h('small.grow1', {}, [x.project_id === t.project_id ? null : x.project, x.due && !x.completed ? `due ${dayWord(x.due)}` : null].filter(Boolean).join(', ')), remove ? h('button.link', { 'aria-label': `Stop waiting on ${x.title}`, onclick: remove }, 'Remove') : null);
  const last = needs.filter((x) => !x.completed && x.due).map((x) => x.due).sort().pop();
  const after = (d, n) => dayIso(dayNo(d) + n), start = last && after(last, 1);
  return [h('h3', {}, 'Waiting on'),
    t.clash && last ? h('div.clash', { role: 'note' }, h('span', {}, `This is planned for ${dayWord(t.start || t.due)}, but it is waiting on a task due ${dayWord(last)}.`),
      h('button.btn', { onclick: () => patch(t, t.start && t.due ? { start, due: after(start, dayNo(t.due) - dayNo(t.start)) } : t.start ? { start } : { due: start }) }, `Move to ${dayWord(start)}`)) : null,
    needs.map((x) => link(x, () => act(() => api('DELETE', `/tasks/${t.id}/needs/${x.id}`)))),
    h('button.btn', { onclick: () => pickNeed(t) }, 'Add a task to wait on'),
    neededBy.length ? [h('h3', {}, 'Holding up'), neededBy.map((x) => link(x))] : null];
}
async function pickNeed(t) {
  let rows;
  try { rows = await api('GET', `/tasks/${t.id}/needs`); } catch (e) { return toast(e.message, true); }
  const list = h('div.repos', {}), draw = (q = '') => {
    const hits = rows.filter((x) => wordsOf(q).every((w) => `${x.title} ${x.project}`.toLowerCase().includes(w.toLowerCase())));
    list.replaceChildren(...hits.slice(0, 100).map((x) => h('button.found', { onclick: async () => { try { await api('POST', `/tasks/${t.id}/needs`, { needs_id: x.id }); closeModal(); await refresh(); } catch (e) { err.textContent = e.message; } } },
      h('span.grow1', {}, h('b', {}, x.title), h('small', {}, x.project)), h('small', {}, x.due ? `Due ${dayWord(x.due)}` : ''))), hits.length ? '' : h('p.hint', {}, 'No matching open tasks.'));
  };
  const err = h('p.err', { role: 'alert' }), find = h('input', { type: 'search', placeholder: 'Find a task', 'aria-label': 'Find a task', oninput: (e) => draw(e.target.value) });
  draw();
  modal('What has to be finished first?', h('p', {}, `Choose a task that must be done before “${t.title}” can start.`), find, list, err, h('div.actions', {}, h('button.btn', { onclick: closeModal }, 'Cancel')));
  find.focus();
}
function labelEditor(t, team) {
  const mine = JSON.parse(t.labels || '[]'), set = (labels) => patch(t, { labels });
  const add = (el) => { const v = el.value.trim(); if (!v) return; el.value = ''; if (!mine.some((l) => l.toLowerCase() === v.toLowerCase())) set([...mine, v]); };
  return h('div.prop.labels', {}, h('span', {}, 'Labels'), h('div.chips', {}, mine.map((l) => h('span.chip', {}, l, h('button', { 'aria-label': `Remove label ${l}`, title: 'Remove', onclick: () => set(mine.filter((x) => x !== l)) }, '✕'))),
    h('input', { key: `label${t.id}`, 'data-draft': '1', list: 'labellist', maxlength: '30', placeholder: 'Add a label', 'aria-label': 'Add a label', onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); add(e.target); } }, onchange: (e) => add(e.target) }),
    h('datalist', { id: 'labellist' }, team.labels.filter((l) => !mine.includes(l)).map((l) => h('option', { value: l })))));
}
function panel(all) {
  if (all.project.role === 'guest') return guestPanel(all);
  const { task: t, project: p, fields, parent, history: past, time, timing, links, needs, neededBy, creator, sections, subtasks, comments, files } = all;
  const team = teamOf(p.team_id);
  const close = () => go(taskHash(null));
  const edit = (tag, prop, props) => h(tag, {
    key: `t${t.id}${prop}`, value: t[prop], ...props,
    oninput: (e) => { e.target.dataset.dirty = '1'; if (tag.startsWith('textarea')) grow(e.target); },
    onblur: (e) => {
      if (!e.target.dataset.dirty || !e.target.isConnected) return;
      delete e.target.dataset.dirty;
      const v = e.target.value.trim();
      if (prop === 'title' && !v) { e.target.value = t.title; return; }
      if (v !== t[prop]) patch(t, { [prop]: v });
    },
    onkeydown: (e) => { if (prop === 'title' && e.key === 'Enter') { e.preventDefault(); e.target.blur(); } },
  });
  const select = (label, value, options, change) => h('label.prop', {}, h('span', {}, label), h('select', { key: `t${t.id}${label}`, onchange: (e) => change(e.target.value) }, options.map(([v, l]) => h('option', { value: String(v), selected: String(v) === String(value ?? '') }, l))));
  const send = (box) => { const body = box.value.trim(); if (body) act(async () => { const r = await api('POST', `/tasks/${t.id}/comments`, { body }); const b = $(`[data-key=comment${t.id}]`); if (b) { b.value = ''; delete b.dataset.dirty; } return r; }); };
  const box = h('textarea.grow', { key: `comment${t.id}`, 'data-draft': '1', rows: 2, placeholder: 'Write a comment. Type @ to mention someone.', 'aria-label': 'Comment', oninput: (e) => { e.target.dataset.dirty = '1'; grow(e.target); }, onkeydown: (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send(e.target); } });
  const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
  return h('aside.panel', { 'data-scroll': `panel${t.id}`, 'aria-label': 'Task details', ondragover: (e) => { if (hasFiles(e)) e.preventDefault(); }, ondrop: (e) => { if (hasFiles(e)) { e.preventDefault(); upload(t, [...e.dataTransfer.files]); } } },
    h('div.panelbar', {},
      h('button.btn', { class: t.completed ? 'good' : '', onclick: () => patch(t, { completed: !t.completed }) }, t.completed ? '✓ Completed' : '✓ Mark complete'), h('span.grow1'),
      h('button.btn.bad', { onclick: () => act(async () => { const r = await api('DELETE', `/tasks/${t.id}`); history.replaceState(null, '', taskHash(parent?.id)); return r; }) }, 'Delete'),
      h('button.icon', { 'aria-label': 'Close task', title: 'Close (Esc)', onclick: close }, '✕')),
    parent ? h('button.link', { onclick: () => go(taskHash(parent.id)) }, `← ${parent.title}`) : null,
    edit('textarea.grow.bigtitle', 'title', { rows: 1, 'aria-label': 'Task name', maxlength: '500' }),
    h('div.props', {},
      select('Assignee', t.assignee_id, [['', 'No assignee'], ...(teamOf(p.team_id)?.members || []).map((m) => [m.id, m.name])], (v) => patch(t, { assignee_id: Number(v) || null })),
      h('label.prop', {}, h('span', {}, 'Start date'), h('input', { type: 'date', key: `t${t.id}start`, value: t.start || '', onchange: (e) => patch(t, { start: e.target.value || null }) })),
      h('label.prop', {}, h('span', {}, 'Due date'), h('input', { type: 'date', key: `t${t.id}due`, value: t.due || '', onchange: (e) => patch(t, { due: e.target.value || null }) })),
      select('Priority', t.priority, [['', 'None'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low']], (v) => patch(t, { priority: v || null })),
      h('label.prop', {}, h('span', {}, 'Estimate'), h('input', { key: `t${t.id}estimate`, 'data-draft': '1', value: t.estimate ? hours(t.estimate) : '', placeholder: 'Such as 2h or 30m', maxlength: '20', onkeydown: (e) => { if (e.key === 'Enter') e.target.blur(); },
        onchange: (e) => { try { const m = minutes(e.target.value); e.target.value = m ? hours(m) : ''; patch(t, { estimate: m || null }); } catch (x) { toast(x.message, true); e.target.value = t.estimate ? hours(t.estimate) : ''; } } }),
        t.sub_estimate ? h('small', {}, `Subtasks: ${hours(t.sub_estimate)}, used instead`) : null),
      parent ? null : select('Repeats', t.repeat, REPEAT, (v) => patch(t, v ? { repeat: v, due: t.due || today() } : { repeat: null })),
      parent ? null : select('Section', t.section_id, sections.map((s) => [s.id, s.name]), (v) => moveTask(t, { section_id: Number(v) })),
      parent ? h('div.prop', {}, h('span', {}, 'Project'), h('a', { href: `#/p/${p.id}/list/${t.id}` }, p.name))
        : select('Project', p.id, [...team.projects.filter((x) => !x.archived || x.id === p.id).map((x) => [x.id, x.name]), ['new', 'New project…']], (v) => changeProject(t, team, v)),
      t.gh_number ? h('div.prop', {}, h('span', {}, 'GitHub'), h('a', { href: /^https:\/\//.test(t.gh_url) ? t.gh_url : '#', target: '_blank', rel: 'noreferrer' }, `${t.gh_repo} ${t.gh_pr ? 'PR' : 'issue'} ${t.gh_number}`))
        : p.gh_repo && p.gh_push ? h('div.prop', {}, h('span', {}, 'GitHub'), h('button.link', { onclick: () => ask('Create a GitHub issue?', `This posts the task name and description to ${p.gh_repo}.`, 'Create issue', () => api('POST', `/tasks/${t.id}/github-issue`)) }, 'Create issue')) : null),
    fields.length ? h('div.props', {}, fields.map((f) => fieldInput(t, f))) : null,
    labelEditor(t, team),
    h('h3', {}, 'Description'),
    edit('textarea.grow.notes', 'notes', { rows: 4, placeholder: 'Add more detail', 'aria-label': 'Description' }),
    parent ? null : [h('h3', {}, 'Subtasks'), h('div.subs', {}, subtasks.map((s) => taskRow(s, p.team_id)), adder(`sub${t.id}`, 'Add subtask…', t.project_id, { parent_id: t.id }))],
    timeEditor(t, p, time, timing),
    codeList(t, links),
    needsEditor(t, needs, neededBy),
    h('h3', {}, 'Files'),
    files.map((f) => h('div.file', {}, /\.(png|jpe?g|gif|webp)$/i.test(f.name) ? h('img', { src: `/api/files/${f.id}`, alt: '', loading: 'lazy' }) : h('span.ext', {}, (f.name.split('.').pop() || 'file').slice(0, 4)),
      h('div.grow1', {}, h('a', { href: `/api/files/${f.id}`, download: f.name }, f.name), h('small', {}, `${sizeOf(f.size)}${f.author ? `, ${f.author}` : ''}, ${ago(f.created)}`)),
      h('button.link', { 'aria-label': `Delete ${f.name}`, onclick: () => act(() => api('DELETE', `/files/${f.id}`)) }, 'Delete'))),
    h('label.btn.attach', {}, 'Attach files', h('input', { type: 'file', multiple: true, 'aria-label': 'Attach files', onchange: (e) => upload(t, [...e.target.files]) })), h('small', {}, 'Or drop them here. 25 MB each at most.'),
    h('button.btn', { onclick: () => compose({ project: p, task: t }) }, 'Message someone about this'),
    h('h3', {}, 'Comments'),
    comments.map((c) => h('div.comment', { 'data-comment': c.id }, h('span.avatar.small', {}, initials(c.author || '?')), h('div.grow1', {}, h('b', {}, c.author || 'Former member'), h('small', {}, ago(c.created)),
      c.user_id === S.me.user.id || p.role === 'admin' ? h('button.link', { onclick: () => act(() => api('DELETE', `/comments/${c.id}`)) }, 'Delete') : null, h('p', {}, withMentions(c.body, c.at))))),
    mentionMenu(box, team.members.filter((m) => m.id !== S.me.user.id)), h('button.btn', { onclick: () => send($(`[data-key=comment${t.id}]`)) }, 'Post comment'),
    h('p.hint', {}, `${creator ? `Added by ${creator}` : t.gh_number ? 'Imported from GitHub' : 'Added'} ${ago(t.created)}`),
    past.length ? h('details.past', { open: S.past, ontoggle: (e) => { S.past = e.target.open; } }, h('summary', {}, `History (${past.length}${past.length === 100 ? '+' : ''})`), past.map((x) => historyRow(x))) : null);
}

const sizeOf = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);
async function upload(t, list) {
  const problems = []; let done = 0;
  for (const f of list) {
    if (f.size > 25 * 1048576) { problems.push(`${f.name} is larger than 25 MB.`); continue; }
    toast(`Uploading ${f.name}…`);
    try {
      const res = await fetch(`/api/tasks/${t.id}/files?name=${encodeURIComponent(f.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Upload failed.');
      done++;
    } catch (e) { problems.push(`${f.name}: ${e.message}`); }
  }
  toast(problems.length ? problems.join(' ') : `${done} file${done === 1 ? '' : 's'} attached`, problems.length > 0);
  await refresh();
}

// ---------- team ----------
function teamPage(r) {
  const t = teamOf(Number(r.id));
  if (!t) return h('main.main', {}, h('div.empty', {}, h('h1', {}, 'Team not found')));
  const admin = t.role === 'admin', { invites = [], github } = S.data;
  const leave = (m) => ask(`Remove ${m.name} from ${t.name}?`, 'Their tasks in this team become unassigned. Their account is kept.', 'Remove', () => api('DELETE', `/teams/${t.id}/members/${m.id}`));
  return h('main.main.narrow', { 'data-scroll': 'team' },
    h('div.head', {}, h('h1', {}, t.name), h('span.grow1'),
      admin ? h('button.btn', { onclick: () => dialog('Rename team', { name: field('Team name', { value: t.name, maxlength: 80 }) }, 'Save', (v) => api('PATCH', `/teams/${t.id}`, v)) }, 'Rename') : null,
      admin ? h('button.primary', { onclick: () => invite(t) }, 'Invite people') : null),
    h('section.box', {}, h('h2', {}, 'Members'), t.members.map((m) => h('div.line', {}, h('span.avatar.small', {}, initials(m.name)), h('div.grow1', {}, h('b', {}, m.name), h('small', {}, m.email)),
      m.id !== S.me.user.id ? h('button.link', { onclick: () => compose({ to: m.id }) }, 'Message') : null,
      admin ? h('select', { 'aria-label': `Role for ${m.name}`, onchange: (e) => act(() => api('PATCH', `/teams/${t.id}/members/${m.id}`, { role: e.target.value }), 'Role updated') }, [['admin', 'Team admin'], ['member', 'Member']].map(([v, l]) => h('option', { value: v, selected: v === m.role }, l))) : h('span', {}, m.role === 'admin' ? 'Team admin' : 'Member'),
      admin ? h('button.link.bad', { onclick: () => leave(m) }, 'Remove') : null))),
    admin && invites.length ? h('section.box', {}, h('h2', {}, 'Waiting to join'), invites.map((i) => h('div.line', {}, h('div.grow1', {}, h('b', {}, i.email), h('small', {}, `${i.role === 'admin' ? 'Team admin' : 'Member'}, link expires ${new Date(i.expires).toLocaleDateString()}`)),
      h('button.link', { onclick: () => sendInvite(t, { email: i.email, role: i.role }) }, 'New link'), h('button.link.bad', { onclick: () => act(() => api('DELETE', `/invites/${i.id}`), 'Invite cancelled') }, 'Cancel')))) : null,
    admin ? h('section.box', {}, h('h2', {}, 'GitHub'),
      github ? [h('p', {}, 'Connected as ', h('b', {}, github.login), '. Issues and pull requests from linked repositories sync every 5 minutes.'),
        h('div.actions', {}, h('button.primary', { onclick: () => importRepos(t) }, 'Import repositories'), h('button.btn', { onclick: () => connect(t) }, 'Replace token'),
          h('button.btn.bad', { onclick: () => ask('Disconnect GitHub?', 'Imported tasks stay, but they stop syncing. The saved token is deleted.', 'Disconnect', () => api('DELETE', `/teams/${t.id}/github`)) }, 'Disconnect'))]
        : [h('p', {}, 'Connect GitHub to turn repositories into projects and bring in their open issues and pull requests.'), h('button.primary', { onclick: () => connect(t) }, 'Connect GitHub')]) : null,
    S.me.user.is_admin && !t.projects.length ? h('button.btn.bad', { onclick: () => ask(`Delete ${t.name}?`, 'Members lose this team, and its knowledge base articles and trash are deleted for good. Accounts are kept.', 'Delete team', async () => { const x = await api('DELETE', `/teams/${t.id}`); history.replaceState(null, '', '#/home'); return x; }) }, 'Delete team') : null);
}
const showLink = (title, note, path) => {
  const url = location.origin + path;
  modal(title, h('p', {}, note), h('input', { value: url, readonly: true, 'aria-label': 'Link', onfocus: (e) => e.target.select() }), h('div.actions', {}, h('button.primary', { onclick: () => copy(url) }, 'Copy link'), h('button.btn', { onclick: closeModal }, 'Done')));
};
async function sendInvite(t, v) {
  const r = await api('POST', `/teams/${t.id}/invites`, v).catch((e) => toast(e.message, true));
  if (!r) return;
  showLink(`Invite for ${v.email}`, `Send this link to ${v.email}. It works once, expires in ${r.days} days, and is only shown now.`, r.path);
  refresh();
}
const invite = (t) => dialog(`Invite someone to ${t.name}`, {
  email: field('Their email', { type: 'email' }), role: choice('Role', [['member', 'Member: can work on every project in this team'], ['admin', 'Team admin: can also invite people and connect GitHub']]),
}, 'Create invite link', async (v) => { const r = await api('POST', `/teams/${t.id}/invites`, v); setTimeout(() => showLink(`Invite for ${v.email}`, `Send this link to ${v.email}. It works once, expires in ${r.days} days, and is only shown now.`, r.path)); });
const connect = (t) => dialog('Connect GitHub', { token: field('Access token', { type: 'password', autocomplete: 'off' }) }, 'Connect', (v) => api('PUT', `/teams/${t.id}/github`, v), {
  done: 'GitHub connected',
  note: [h('p', {}, 'Create a ', h('a', { href: 'https://github.com/settings/personal-access-tokens/new', target: '_blank', rel: 'noreferrer' }, 'fine-grained token on GitHub'), ', choose your repositories, and allow these repository permissions:'),
    h('ul', {}, h('li', {}, 'Issues: Read and write (imported projects send changes back to GitHub)'), h('li', {}, 'Pull requests: Read-only'), h('li', {}, 'Contents: Read-only (to show commits)')), h('p', {}, 'The token is stored encrypted on this server and is never shown again.')],
});
async function importRepos(t) {
  modal('Import repositories', h('p', {}, 'Loading your repositories…'));
  let repos;
  try { repos = await api('GET', `/teams/${t.id}/github/repos`); } catch (e) { closeModal(); return toast(e.message, true); }
  const picked = new Set(), go1 = h('button.primary', { disabled: true, onclick: run }, 'Import');
  const list = h('div.repos', {}), draw = (q = '') => list.replaceChildren(...repos.filter((r) => r.name.toLowerCase().includes(q.toLowerCase())).map((r) => h('label.line', {},
    h('input', { type: 'checkbox', disabled: r.linked, checked: r.linked || picked.has(r.name), onchange: (e) => { picked[e.target.checked ? 'add' : 'delete'](r.name); go1.disabled = !picked.size; go1.textContent = picked.size ? `Import ${picked.size}` : 'Import'; } }),
    h('div.grow1', {}, h('b', {}, r.name), h('small', {}, r.linked ? 'Already a project' : `${r.private ? 'Private' : 'Public'}, ${r.open} open`)))));
  async function run() {
    go1.disabled = true; go1.textContent = 'Importing…';
    try { const r = await api('POST', `/teams/${t.id}/github/import`, { repos: [...picked] }); closeModal(); toast(r.errors.length ? r.errors.join(' ') : `${r.ids.length} project${r.ids.length === 1 ? '' : 's'} added`, r.errors.length > 0); refresh(); }
    catch (e) { toast(e.message, true); go1.disabled = false; go1.textContent = 'Import'; }
  }
  draw();
  modal('Import repositories', h('p', {}, 'Each repository becomes a project with its open issues and pull requests. Two-way sync starts on: completing, renaming or describing a task here updates its issue on GitHub. You can turn that off in Project settings.'), h('input', { type: 'search', placeholder: 'Filter', 'aria-label': 'Filter repositories', oninput: (e) => draw(e.target.value) }),
    repos.length ? list : h('p.hint', {}, 'This token has no repositories.'), h('div.actions', {}, go1, h('button.btn', { onclick: closeModal }, 'Cancel')));
}

// ---------- site admin ----------
function adminPage() {
  const me = S.me.user, { users, backup } = S.data, stale = !backup.at || Date.now() - new Date(backup.at) > 3 * 86400000;
  return h('main.main.narrow', { 'data-scroll': 'admin' },
    h('div.head', {}, h('h1', {}, 'Site admin')),
    h('section.box', {}, h('div.line', {}, h('h2.grow1', {}, 'Teams'), h('button.btn', { onclick: () => dialog('New team', { name: field('Team name', { maxlength: 80 }) }, 'Create team', (v) => api('POST', '/teams', v)) }, 'New team')),
      S.me.teams.map((t) => h('div.line', {}, h('div.grow1', {}, h('a', { href: `#/team/${t.id}` }, t.name), h('small', {}, `${t.members.length} member${t.members.length === 1 ? '' : 's'}, ${t.projects.length} project${t.projects.length === 1 ? '' : 's'}`)), h('button.link', { onclick: () => invite(t) }, 'Invite')))),
    h('section.box', {}, h('h2', {}, 'Off-server backup'), h('p', { class: stale ? 'late' : '' }, backup.at ? `Last copy: ${dueLabel(iso(new Date(backup.at)))} at ${new Date(backup.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}.${stale ? ' This is more than 3 days old.' : ''}` : 'No copy has been made yet.'), h('p.hint', {}, 'A nightly copy of the database, attached files and encryption key to another computer. You get an Inbox notice if copies stop for 3 days.')),
    adminExtras(S.data.mail),
    h('section.box', {}, h('h2', {}, 'People'), users.map((u) => h('div.line', {}, h('span.avatar.small', {}, initials(u.name)),
      h('div.grow1', { class: u.disabled ? 'done' : '' }, h('b', {}, u.name), h('small', {}, `${u.email}${u.teams.length ? ` · ${u.teams.map((t) => t.name + (t.role === 'admin' ? ' (admin)' : '')).join(', ')}` : ''}`)),
      u.is_admin ? h('span.chip', {}, 'Site admin') : null, u.disabled ? h('span.chip', {}, 'Turned off') : null,
      u.id === me.id ? null : [
        h('button.link', { onclick: async () => { try { const r = await api('POST', `/admin/users/${u.id}/reset`); showLink(`Password reset for ${u.name}`, 'Send them this link. It works once and expires in 1 day.', r.path); } catch (e) { toast(e.message, true); } } }, 'Reset password'),
        h('button.link', { onclick: () => ask(u.is_admin ? `Remove ${u.name} as site admin?` : `Make ${u.name} a site admin?`, u.is_admin ? 'They keep their team roles.' : 'They will be able to see and manage every team.', u.is_admin ? 'Remove access' : 'Make site admin', () => api('PATCH', `/admin/users/${u.id}`, { is_admin: !u.is_admin })) }, u.is_admin ? 'Remove admin' : 'Make admin'),
        u.disabled ? h('button.link', { onclick: () => act(() => api('PATCH', `/admin/users/${u.id}`, { disabled: false }), 'Account turned on') }, 'Turn on')
          : h('button.link.bad', { onclick: () => ask(`Turn off ${u.name}'s account?`, 'They are signed out and cannot sign in until you turn it back on.', 'Turn off', () => api('PATCH', `/admin/users/${u.id}`, { disabled: true })) }, 'Turn off')]))));
}

// ---------- dialogs ----------
function closeModal() { $('dialog')?.remove(); }
function modal(title, ...kids) {
  closeModal();
  const d = h('dialog', { 'aria-label': title, onclose: () => d.remove(), onmousedown: (e) => { if (e.target === d) closeModal(); } }, h('div.dlg', {}, h('h2', {}, title), ...kids));
  document.body.append(d); d.showModal();
  return d;
}
let fid = 0;
const field = (label, props = {}) => { const id = `f${++fid}`; return { label, id, el: h(props.rows ? 'textarea' : 'input', { id, autocomplete: 'off', ...props }) }; };
const choice = (label, options, value) => { const id = `f${++fid}`; return { label, id, el: h('select', { id }, options.map(([v, l]) => h('option', { value: String(v), selected: String(v) === String(value) }, l))) }; };
const fieldRows = (fields) => Object.values(fields).map((f) => h('div.field', {}, h('label', { for: f.id }, f.label), f.el));
const values = (fields) => Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, f.el.type === 'checkbox' ? f.el.checked : f.el.value]));
function form(fields, label, save, { note, extra = [], cancel } = {}) {
  const err = h('p.err', { role: 'alert' }), ok = h('button.primary', { type: 'submit' }, label);
  const run = async (fn, btn) => { err.textContent = ''; btn.disabled = true; try { await fn(); } catch (e) { err.textContent = e.message; } btn.disabled = false; };
  return h('form', { onsubmit: (e) => { e.preventDefault(); run(() => save(values(fields)), ok); } }, note, fieldRows(fields), err,
    h('div.actions', {}, ok, cancel ? h('button.btn', { type: 'button', onclick: closeModal }, 'Cancel') : null),
    extra.length ? h('div.actions.more', {}, extra.map((x) => h('button.btn', { type: 'button', class: x.bad ? 'bad' : '', disabled: !!x.off, onclick: (e) => (x.open ? x.open() : x.confirm ? ask(x.label, x.confirm, x.label, x.run) : run(async () => { await x.run(); closeModal(); await refresh(); }, e.target)) }, x.label))) : null);
}
function dialog(title, fields, label, save, opts = {}) {
  const d = modal(title, form(fields, label, async (v) => { const r = await save(v); d.remove(); if (r?.warning) toast(r.warning, true); else if (opts.done) toast(opts.done); await refresh(); opts.after?.(); }, { ...opts, cancel: true }));
  d.querySelector('input,textarea,select')?.focus();
}
function ask(title, note, label, run) {
  const ok = h('button.primary', { onclick: () => { closeModal(); act(run); } }, label);
  modal(title, h('p', {}, note), h('div.actions', {}, ok, h('button.btn', { onclick: closeModal }, 'Cancel')));
}
// The short version, used while moving a task into a new project.
function newEmptyProject(t, then) {
  dialog(`New project in ${t.name}`, { name: field('Project name', { maxlength: 120 }), color: choice('Color', S.me.colors.map((c) => [c, c[0].toUpperCase() + c.slice(1)])) }, 'Create project',
    async (v) => { const r = await api('POST', `/teams/${t.id}/projects`, v); if (then) await then(r.id); else history.pushState(null, '', `#/p/${r.id}/list`); });
}
async function newProject(t) {
  let list;
  try { list = await api('GET', `/teams/${t.id}/templates`); } catch (e) { return toast(e.message, true); }
  let picked = null;
  const start = field('Start date', { type: 'date', value: today() });
  const fields = { name: field('Project name', { maxlength: 120 }), color: choice('Color', S.me.colors.map((c) => [c, c[0].toUpperCase() + c.slice(1)])) };
  const when = h('div.field', { hidden: true }, h('label', { for: start.id }, 'Start date'), start.el, h('small', {}, 'Task dates are set from this day. Clear it to leave dates, and repeats, out.'));
  const option = (x) => h('label.tpl', {},
    h('input', { type: 'radio', name: 'template', checked: !x, onchange: () => { picked = x; when.hidden = !x?.dated; } }),
    h('span.grow1', {}, h('b', {}, x ? x.name : 'Blank project'), h('small', {}, x ? x.about.length > 110 ? `${x.about.slice(0, 110)}…` : x.about : 'Three sections and no tasks.'),
      x ? h('small', {}, `${x.sections.length} sections, ${x.tasks} task${x.tasks === 1 ? '' : 's'}${x.ideas ? ', brainstorming panel' : ''}`) : null),
    x?.canDelete ? h('button.link.bad', { type: 'button', onclick: (e) => { e.preventDefault(); ask(`Delete the template “${x.name}”?`, 'Projects made from it are not affected.', 'Delete template', () => api('DELETE', `/templates/${x.id.slice(1)}`)); } }, 'Delete') : null);
  dialog(`New project in ${t.name}`, fields, 'Create project', async (v) => {
    const r = await api('POST', `/teams/${t.id}/projects`, { ...v, template: picked?.id, start: picked?.dated ? start.el.value || null : null });
    if (picked?.ideas) S.ideas = true;
    history.pushState(null, '', `#/p/${r.id}/list`);
  });
  $('dialog').classList.add('wide');
  $('dialog .err').before(h('fieldset', {}, h('legend', {}, 'Start from'),
    h('div.tpls', {}, option(null), list.builtin.map(option)), list.saved.length ? [h('h3', {}, 'Saved by your team'), h('div.tpls', {}, list.saved.map(option))] : null), when);
}
const saveTemplate = (p) => dialog('Save as template', { name: field('Template name', { value: p.name, maxlength: 80 }) }, 'Save template', async (v) => {
  const r = await api('POST', `/projects/${p.id}/template`, v);
  toast(`Template saved.${r.skipped ? ` ${r.skipped} task${r.skipped === 1 ? '' : 's'} linked to GitHub left out.` : ''} Choose it when you create a project.`);
}, { note: h('p.hint', {}, 'Copies the sections, tasks, subtasks, labels, priorities, repeats and dates, counted from the start. Completed tasks are included as open ones. People, comments, files and tasks linked to GitHub are left out. Everyone in the team can use it.') });
// ---------- fields and rules ----------
const FIELD_TYPES = [['text', 'Text'], ['number', 'Number'], ['date', 'Date'], ['choice', 'Choice from a list'], ['check', 'Yes or no']];
function customize() {
  const { project: p, fields, rules, sections } = S.data;
  const redo = async (fn) => { const r = await act(fn); if (S.data?.project?.id === p.id) customize(); return r; };
  const del = (url) => redo(() => api('DELETE', url));
  const done = sections.find((s) => s.name.toLowerCase() === 'done');
  // Ready-made rules, offered until the project has them.
  const ideas = !done ? [] : [
    { text: `When a task is put in “${done.name}”, complete it.`, cause: { type: 'moved', value: done.id }, effects: [{ type: 'complete' }] },
    { text: `When a task is completed, move it to “${done.name}”.`, cause: { type: 'completed' }, effects: [{ type: 'move', value: done.id }] },
  ].filter((x) => !rules.some((r) => r.text === x.text));
  modal('Fields and rules',
    h('h3', {}, 'Custom fields'), h('p.hint', {}, 'Extra details to keep on every task in this project, such as client, cost or version.'),
    fields.map((f) => h('div.line', {}, h('span.grow1', {}, h('b', {}, f.name), h('small', {}, [FIELD_TYPES.find(([v]) => v === f.type)[1], f.type === 'choice' ? f.options.map((o) => o.name).join(', ') : null, f.shown ? null : 'not shown in lists'].filter(Boolean).join(': '))),
      h('button.link', { 'aria-label': `Edit ${f.name}`, onclick: () => editField(p, f) }, 'Edit'), h('button.link.bad', { 'aria-label': `Delete ${f.name}`, onclick: () => del(`/fields/${f.id}`) }, 'Delete'))),
    h('button.btn', { onclick: () => editField(p) }, 'Add field'),
    h('h3', {}, 'Automatic rules'), h('p.hint', {}, 'TaskTracker does these for you when a task changes. They do not apply to subtasks.'),
    rules.map((r) => h('div.line', {}, h('label.check', {}, h('input', { type: 'checkbox', checked: !!r.active, 'aria-label': `Turn on: ${r.text}`, onchange: (e) => redo(() => api('PATCH', `/rules/${r.id}`, { active: e.target.checked })) })),
      h('span.grow1', { class: r.active ? '' : 'off' }, r.text, r.broken ? h('small.late', {}, 'Not running, because something it uses was deleted. Edit it to fix that.') : h('small', {}, r.runs ? `Ran ${r.runs} time${r.runs === 1 ? '' : 's'}, last ${ago(r.last_run)}` : 'Has not run yet')),
      h('button.link', { 'aria-label': `Edit rule: ${r.text}`, onclick: () => editRule(p, r) }, 'Edit'), h('button.link.bad', { 'aria-label': `Delete rule: ${r.text}`, onclick: () => del(`/rules/${r.id}`) }, 'Delete'))),
    ideas.map((x) => h('div.line.idea1', {}, h('span.grow1', {}, x.text, h('small', {}, 'Suggestion')), h('button.link', { 'aria-label': `Add rule: ${x.text}`, onclick: () => redo(() => api('POST', `/projects/${p.id}/rules`, x)) }, 'Add'))),
    h('button.btn', { onclick: () => editRule(p) }, 'Add rule'), h('div.actions', {}, h('button.btn', { onclick: closeModal }, 'Close')));
}
function editField(p, f) {
  const type = choice('Type', FIELD_TYPES, f?.type || 'text'), box = h('div.opts'), options = { label: 'Choices', id: '', el: box };
  if (f) type.el.disabled = true;
  const row = (o) => { const r = h('div.optrow', { 'data-id': o?.id || '' }, h('input', { value: o?.name || '', maxlength: '60', 'aria-label': 'Choice', onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); more.before(row()); more.previousSibling.firstChild.focus(); } } }), h('button.link', { type: 'button', onclick: () => r.remove() }, 'Remove')); return r; };
  const more = h('button.btn', { type: 'button', onclick: () => { more.before(row()); more.previousSibling.firstChild.focus(); } }, 'Add choice');
  box.append(...(f?.options?.length ? f.options : [null, null]).map(row), more);
  const show = () => { box.closest('.field').hidden = type.el.value !== 'choice'; };
  type.el.addEventListener('change', show);
  dialog(f ? `Edit ${f.name}` : 'Add field', { name: field('Field name', { value: f?.name || '', maxlength: 60, placeholder: 'Client' }), type, options, shown: field('Show it on tasks in lists and boards', { type: 'checkbox', checked: f ? !!f.shown : true }) }, f ? 'Save' : 'Add field', (v) => {
    const body = { name: v.name, shown: v.shown };
    if (type.el.value === 'choice') body.options = [...box.querySelectorAll('.optrow')].map((r) => ({ id: r.dataset.id || undefined, name: r.firstChild.value.trim() })).filter((o) => o.name);
    return f ? api('PATCH', `/fields/${f.id}`, body) : api('POST', `/projects/${p.id}/fields`, { ...body, type: v.type });
  }, { after: customize, note: f?.type === 'choice' ? h('p.hint', {}, 'Tasks follow a renamed choice. Removing a choice clears it from its tasks.') : null });
  show();
}
function editRule(p, r) {
  const { fields, sections } = S.data, team = teamOf(p.team_id), people = team.members.map((m) => [m.id, m.name]);
  const PRI = [['high', 'High'], ['medium', 'Medium'], ['low', 'Low']], secs = sections.map((s) => [s.id, s.name]);
  const picks = fields.flatMap((f) => (f.type === 'choice' ? f.options.map((o) => [`${f.id}:${o.id}`, `${f.name}: ${o.name}`]) : f.type === 'check' ? [[`${f.id}:1`, `${f.name}: yes`]] : []));
  const CAUSE = [['added', 'a task is added to this project'], ['moved', 'a task is put in a section'], ['completed', 'a task is completed'], ['label', 'a task gets a label'], ['priority', 'a task gets a priority'], ['assigned', 'a task is assigned'], ...(picks.length ? [['field', 'a custom field is set']] : [])];
  const EFFECT = [['move', 'move it to a section'], ['complete', 'complete it'], ['assign', 'assign it to'], ['priority', 'set its priority'], ['label', 'add a label'], ['due', 'set a due date, if it has none'], ...(picks.length ? [['field', 'set a custom field']] : []), ['tell', 'tell someone in their Inbox']];
  const options = { moved: secs, move: secs, priority: PRI, assigned: [['', 'Anyone'], ...people], assign: [['', 'Nobody'], ...people], tell: people, field: picks };
  // The control for the second half of a line, and how to read it.
  const part = (list, types, now, name) => {
    const type = h('select', { 'aria-label': name }, types.map(([v, l]) => h('option', { value: v, selected: v === now?.type }, l))), slot = h('span.slot');
    const draw = (value) => {
      const k = type.value, opts = k === 'priority' && list ? [...PRI, ['', 'None']] : options[k];
      slot.replaceChildren(...(k === 'label' ? [h('input', { maxlength: '30', value: value || '', placeholder: 'Label, such as bug', 'aria-label': 'Label', list: 'rulelabels' })]
        : k === 'due' ? [h('input.days', { type: 'number', min: '0', max: '365', value: String(value ?? 3), 'aria-label': 'Days' }), ' days later']
          : opts ? [h('select', { 'aria-label': 'Value' }, opts.map(([v, l]) => h('option', { value: String(v), selected: String(v) === String(value ?? '') }, l)))] : []));
    };
    type.addEventListener('change', () => draw()); draw(now?.value);
    const read = () => { const k = type.value, v = slot.querySelector('input,select')?.value; return { type: k, value: ['moved', 'move', 'assigned', 'assign', 'tell'].includes(k) ? Number(v) || null : k === 'due' ? (v === '' ? null : Number(v)) : v ?? null }; };
    return { el: h('div.rulepart', {}, type, slot), read };
  };
  const when = part(false, CAUSE, r?.cause, 'When'), acts = [], box = h('div.opts');
  const add = (e) => { const a = part(true, EFFECT, e, 'Do'); a.el.append(h('button.link', { type: 'button', onclick: () => { if (acts.length > 1) { acts.splice(acts.indexOf(a), 1); a.el.remove(); } } }, 'Remove')); acts.push(a); more.before(a.el); };
  const more = h('button.btn', { type: 'button', onclick: () => { if (acts.length < 5) add(); } }, 'Add another action');
  const names = [...new Set([...team.labels, ...[...S.data.tasks, ...S.data.subtasks].flatMap(labelNames)])];
  box.append(more); (r?.effects || [null]).forEach(add);
  dialog(r ? 'Edit rule' : 'Add rule', { when: { label: 'When', id: '', el: when.el }, contains: field('Only if its name contains (optional)', { value: r?.cause.contains || '', maxlength: 100 }), then: { label: 'Then', id: '', el: box } }, r ? 'Save' : 'Add rule',
    (v) => { const body = { cause: { ...when.read(), contains: v.contains }, effects: acts.map((a) => a.read()) }; return r ? api('PATCH', `/rules/${r.id}`, body) : api('POST', `/projects/${p.id}/rules`, body); },
    { after: customize, note: h('datalist', { id: 'rulelabels' }, names.map((n) => h('option', { value: n }))) });
}
function projectSettings(p) {
  const admin = p.role === 'admin';
  const fields = { name: field('Project name', { value: p.name, maxlength: 120 }), description: field('Description', { value: p.description, rows: 3 }), color: choice('Color', S.me.colors.map((c) => [c, c[0].toUpperCase() + c.slice(1)]), p.color) };
  fields.ideas = field('Show the brainstorming panel, where the team adds ideas and votes', { type: 'checkbox', checked: !!p.ideas });
  if (admin && (S.data.github || p.gh_repo)) {
    fields.gh_repo = field('GitHub repository (owner/name, blank for none)', { value: p.gh_repo || '', placeholder: 'owner/name' });
    if (p.gh_repo) fields.gh_push = field(`Send changes back to GitHub: completing, renaming or describing a linked task here updates its issue`, { type: 'checkbox', checked: !!p.gh_push });
  }
  dialog('Project settings', fields, 'Save', (v) => {
    if ((v.gh_repo ?? null) !== null && v.gh_repo.trim() === (p.gh_repo || '')) delete v.gh_repo;
    if ('gh_repo' in v) delete v.gh_push;
    return api('PATCH', `/projects/${p.id}`, v);
  }, {
    note: admin && !S.data.github ? h('p.hint', {}, 'To link a repository, connect GitHub on the team page first.') : null,
    extra: [{ label: 'Save as template', open: () => saveTemplate(p) }, ...(admin ? [{ label: p.archived ? 'Restore project' : 'Archive project', run: () => api('PATCH', `/projects/${p.id}`, { archived: !p.archived }) },
      { label: 'Delete project', bad: true, confirm: `Delete “${p.name}” with all its tasks, comments and files? It stays in the trash for 30 days. Its knowledge base articles are kept as general team articles.`, run: async () => { const r = await api('DELETE', `/projects/${p.id}`); history.replaceState(null, '', '#/home'); return r; } }] : [])],
  });
}
function quickAdd({ due } = {}) {
  const projects = allProjects();
  if (!projects.length) return S.me.teams.length ? newProject(S.me.teams[0]) : toast('You need to be in a team first.', true);
  const r = route(), start = r.page === 'p' ? r.id : Number(store.get('last')) || projects[0].id;
  const project = choice('Project', projects.map((p) => [p.id, S.me.teams.length > 1 ? `${p.name} (${p.team.name})` : p.name]), start);
  const who = choice('Assignee', []);
  const fill = () => { const t = projects.find((p) => p.id === Number(project.el.value)).team; who.el.replaceChildren(h('option', { value: '' }, 'No assignee'), ...t.members.map((m) => h('option', { value: String(m.id), selected: m.id === S.me.user.id }, m.name))); };
  fill();
  // What is typed in the name fills in the fields below it. Whatever was changed last wins.
  const title = field('Task name', { maxlength: 500 }), fields = { title, project, who, due: field('Due date', { type: 'date', value: due || '' }), estimate: field('Estimate (optional)', { placeholder: 'Such as 2h or 30m', maxlength: 20 }),
    priority: choice('Priority', [['', 'None'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low']], ''), start: field('Start date (optional)', { type: 'date' }), repeat: choice('Repeats', REPEAT, '') };
  const base = {}, seen = {}, KEYS = ['project', 'who', 'due', 'estimate', 'priority', 'repeat'], teamAt = (id) => projects.find((p) => p.id === Number(id)).team;
  let plain = false, name = '';
  for (const k of KEYS) base[k] = fields[k].el.value;
  const put = (k, v) => { const el = fields[k].el; el.value = v; if (el.value !== v) el.value = ''; };
  const setProject = (v) => { if (project.el.value === v) return; project.el.value = v; const w = who.el.value; fill(); put('who', w); };
  const reads = h('p.hint', { 'aria-live': 'polite' });
  const read = () => {
    const raw = title.el.value, p = plain ? { title: raw.trim() } : parseQuick(raw, { projects, me: S.me.user.id, project: projects.find((x) => x.id === Number(project.el.value)), members: (x) => teamAt(x.id).members, today: today(), dayFirst: new Intl.DateTimeFormat().formatToParts()[0].type === 'day' });
    const got = { project: p.project && String(p.project.id), who: p.who && String(p.who.id), due: p.due, estimate: p.estimate && hours(p.estimate), priority: p.priority, repeat: p.repeat };
    for (const k of KEYS) if (got[k] !== seen[k]) { seen[k] = got[k]; const v = got[k] ?? base[k]; if (k === 'project') setProject(v); else put(k, v); }
    name = p.title;
    const changed = name !== raw.trim().replace(/\s+/g, ' ');
    reads.replaceChildren(...(changed || plain ? [plain ? 'Keeping the name exactly as typed. ' : `Will be named “${name}”. `, h('button.link', { type: 'button', onclick: () => { plain = !plain; read(); title.el.focus(); } }, plain ? 'Read dates and names from it' : 'Keep it as typed')]
      : ['Try: Fix login page friday 2h #project @person !high']));
  };
  title.el.addEventListener('input', read);
  project.el.addEventListener('change', () => { const w = who.el.value; fill(); put('who', [...who.el.options].some((o) => o.value === w) ? w : base.who); });
  for (const k of KEYS) fields[k].el.addEventListener('input', () => { base[k] = fields[k].el.value; });
  read();
  dialog('Add task', fields, 'Add task', (v) => {
    store.set('last', v.project);
    return api('POST', `/projects/${v.project}/tasks`, { title: name, estimate: minutes(v.estimate) || null, priority: v.priority || null, assignee_id: Number(v.who) || null, start: v.start || null, due: v.due || (v.repeat ? v.start || today() : null), repeat: v.repeat || null });
  }, { done: 'Task added' });
  title.el.after(reads);
}
function account() {
  const u = S.me.user;
  const f = { current: field('Current password', { type: 'password', autocomplete: 'current-password' }), next: field('New password', { type: 'password', autocomplete: 'new-password' }) };
  modal(u.name, h('p', {}, u.email), h('button.btn', { onclick: async () => { await api('POST', '/logout').catch(() => {}); closeModal(); undos.length = 0; S.me = null; history.replaceState(null, '', '#/'); boot(); } }, 'Sign out'),
    h('h3', {}, 'Your settings'), h('div.actions.tight', {}, h('button.btn', { onclick: mailPrefs }, 'Email'), isGuest() ? null : h('button.btn', { onclick: feedDialog }, 'Calendar link'), S.me.timetracker.url && !isGuest() ? h('button.btn', { onclick: connectTracker }, 'TimeTracker') : null),
    h('h3', {}, 'Change password'), form(f, 'Change password', async (v) => { await api('POST', '/password', v); closeModal(); toast('Password changed. Other devices were signed out.'); }, { cancel: true }));
}

// ---------- signed out ----------
function gate(title, ...kids) {
  closeModal();
  $('#app').replaceChildren(h('main.gate', {}, h('div.gatebox', {}, h('div.brand', {}, h('img', { src: '/icon.svg', alt: '', width: 32, height: 32 }), 'TaskTracker'), h('h1', {}, title), ...kids)));
  $('#app input')?.focus();
}
const enter = () => { history.replaceState(null, '', '#/home'); return boot(); };
const newPass = () => field('Password (10 characters or more)', { type: 'password', autocomplete: 'new-password' });
async function boot() {
  const r = route();
  try {
    if (r.page === 'setup') {
      if (!(await api('GET', '/status')).needsSetup) return enter();
      return gate('Create the site admin', form({ name: field('Your name', { autocomplete: 'name' }), email: field('Email', { type: 'email', autocomplete: 'username' }), password: newPass(), team: field('First team name') }, 'Create account',
        async (v) => { await api('POST', '/setup', { ...v, code: r.id }); await enter(); }));
    }
    if (r.page === 'request') return requestGate(r.id);
    if (r.page === 'invite' || r.page === 'reset') {
      const l = await api('POST', '/link', { token: r.id }).catch((e) => ({ error: e.message }));
      if (l.error) return gate('This link does not work', h('p', {}, l.error), h('a.btn', { href: '#/home' }, 'Go to sign in'));
      const accept = async (v) => { await api('POST', '/link/accept', { ...v, token: r.id }); await enter(); };
      if (l.kind === 'reset') return gate('Choose a new password', h('p', {}, l.email), form({ password: newPass() }, 'Save password', accept));
      const what = l.project ? h('p', {}, `${l.team} shared this project with ${l.email}.`) : h('p', {}, 'You are invited as ', h('b', {}, l.role === 'admin' ? 'team admin' : 'member'), ` with ${l.email}.`);
      return gate(l.project ? `See ${l.project}` : `Join ${l.team}`, what, form(l.signedIn ? {} : l.hasAccount ? { password: field('Your TaskTracker password', { type: 'password', autocomplete: 'current-password' }) } : { name: field('Your name', { autocomplete: 'name' }), password: newPass() }, l.project ? 'Open project' : 'Join team', accept));
    }
    try { S.me = await api('GET', '/me'); } catch {
      const { needsSetup } = await api('GET', '/status');
      if (needsSetup) return gate('Setup needed', h('p', {}, 'Open the setup link from the server to create the first account.'));
      return gate('Sign in', form({ email: field('Email', { type: 'email', autocomplete: 'username' }), password: field('Password', { type: 'password', autocomplete: 'current-password' }) }, 'Sign in', async (v) => { await api('POST', '/login', v); await boot(); }),
        h('p.hint', {}, 'New here? Ask a team admin for an invite link. Forgot your password? The site admin can send you a reset link.'));
    }
    await refresh();
  } catch (e) { gate('TaskTracker is not responding', h('p', {}, e.message), h('button.btn', { onclick: boot }, 'Try again')); }
}
addEventListener('hashchange', () => {
  if (['invite', 'reset', 'setup', 'request'].includes(route().page) || !S.me) return boot();
  refresh().catch((e) => toast(e.message, true));
});
let goAt = -9999;
const SHORTCUTS = [['Q', 'Add a task'], ['/', 'Search'], ['J and K', 'Move down and up the tasks on the page'], ['Enter', 'Open the chosen task'], ['X', 'Complete the chosen task'], ['Esc', 'Close the open task'], ['Z', 'Undo the last change'],
  ['G then H', 'Home'], ['G then M', 'My tasks'], ['G then P', 'Plan my week'], ['G then I', 'Inbox'], ['G then A', 'All tasks'], ['G then R', 'Status report'], ['G then K', 'Knowledge base'], ['G then O', 'Projects'], ['G then T', 'Time'], ['Ctrl and click', 'Select several tasks to change together'], ['?', 'This list']];
const shortcuts = () => modal('Keyboard shortcuts', h('dl.keys', {}, SHORTCUTS.map(([k, what]) => h('div', {}, h('dt', {}, k), h('dd', {}, what)))), h('div.actions', {}, h('button.btn', { onclick: closeModal }, 'Close')));
addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName), ctrl = e.ctrlKey || e.metaKey;
  if (!S.me || $('dialog') || e.altKey || (ctrl && (typing || e.shiftKey || e.key.toLowerCase() !== 'z'))) return;
  if (e.key === 'Escape' && route().task) { if (typing) e.target.blur(); else go(taskHash(null)); }
  if (typing) return;
  const key = e.key.toLowerCase(), to = performance.now() - goAt < 1500 && { h: '#/home', m: `#/tasks/${store.get('tasksView', 'list')}`, p: '#/plan', i: '#/inbox', a: '#/all', r: '#/report', k: '#/kb', o: '#/projects', t: '#/time' }[key];
  goAt = key === 'g' ? performance.now() : -9999;
  const rows = [...document.querySelectorAll('.main [data-key^="row"]')], at = rows.indexOf(document.activeElement);
  const run = to ? () => go(to) : {
    q: () => quickAdd(), z: () => undo(), '/': () => { const s = $('[data-key=search]'); s.focus(); s.select(); }, '?': shortcuts,
    j: () => rows[Math.min(at + 1, rows.length - 1)]?.focus(), k: () => rows[Math.max(at - 1, 0)]?.focus(),
    // Move on first, because the finished task may leave the list.
    x: () => { if (at < 0) return; const done = rows[at].parentElement.querySelector('.tick'); (rows[at + 1] || rows[at - 1])?.focus(); done.click(); },
  }[key];
  if (run) { e.preventDefault(); run(); }
});
// Pick up other people's changes.
const poll = (quiet) => { if (S.me && S.route && !document.hidden && !$('dialog') && !$('details.menu[open]') && !$('[data-editing]') && !$('.atmenu:not([hidden])') && !dragging) refresh(quiet === true).catch(() => {}); };
setInterval(poll, 20000);
// Brainstorming feels shared only if ideas show up quickly.
setInterval(() => { if (S.data?.ideas && S.ideas && !S.task && S.route.page === 'p') poll(true); }, 5000);
addEventListener('focus', poll);
boot();
