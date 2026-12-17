'use strict';
// Bulk changes, projects overview, activity, time, import, calendar feed, guests, request forms and email settings.
// Loaded before app.js, so nothing here may run before the app starts.

// A button that opens a small menu. items: [label, action or address]
const menu = (label, items) => h('details.menu', {}, h('summary.btn', {}, label), h('div.menuitems', {}, items.filter(Boolean).map(([l, go1]) => (typeof go1 === 'string' ? h('a', { href: go1 }, l)
  : h('button', { onclick: (e) => { e.target.closest('details').open = false; go1(); } }, l)))));
addEventListener('click', (e) => { for (const d of document.querySelectorAll('details.menu[open]')) if (!d.contains(e.target)) d.open = false; });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ---------- many tasks at once ----------
const S2 = { rows: new Map() }; // tasks drawn on the page now
const picks = () => [...S2.rows.values()].filter((t) => S.picked.has(t.id)); // in page order
function stopPicking() { S.picking = false; S.picked.clear(); S.pickAt = null; }
const selectButton = () => h('button.btn', { class: S.picking ? 'good' : '', 'aria-pressed': String(!!S.picking), title: 'Change several tasks at once', onclick: () => { if (S.picking) stopPicking(); else S.picking = true; render(); } }, S.picking ? 'Stop selecting' : 'Select');
function choose(t, e) {
  const on = !S.picked.has(t.id), order = [...document.querySelectorAll('.main [data-pick]')].map((x) => Number(x.dataset.pick)), a = order.indexOf(S.pickAt), b = order.indexOf(t.id);
  S.picking = true;
  if (e?.shiftKey && a >= 0 && b >= 0) { getSelection()?.removeAllRanges(); order.slice(Math.min(a, b), Math.max(a, b) + 1).forEach((id) => S.picked.add(id)); } else S.picked[on ? 'add' : 'delete'](t.id);
  S.pickAt = t.id; render();
}
const pickBox = (t) => h('input.pick', { type: 'checkbox', key: `pick${t.id}`, 'data-pick': String(t.id), checked: S.picked.has(t.id), 'aria-label': `Select ${t.title}`, onclick: (e) => { e.stopPropagation(); choose(t, e); } });
async function bulk(body, what = 'changed') {
  const rows = new Map(picks().map((t) => [t.id, t]));
  const order = S.route.page === 'p' && body.section_id ? [...S.data.tasks] : [];
  const r = await act(() => api('POST', '/tasks/bulk', { ids: [...rows.keys()], ...body }));
  if (!r) return;
  const bad = r.failed.length ? ` ${r.failed.length} could not be ${what}: ${r.failed[0].why}` : '', ran = r.done.filter((d) => d.ruled).length;
  const say = `${plural(r.done.length, 'task')} ${what}.${ran ? ` Rules ran for ${ran}.` : ''}${bad}`;
  if (body.remove) { S.picked.clear(); render(); }
  if (!r.done.length) return toast(say, true);
  canUndo({ what: say, run: async () => {
    if (body.remove) { for (const x of r.trashed) await api('POST', `/trash/${x}/restore`); return null; }
    const items = r.done.map((d) => {
      const t = rows.get(d.id), keys = [...Object.keys(body.set || {}), ...(body.add_label || body.remove_label ? ['labels'] : []), ...(body.set && 'due' in body.set ? ['start', ...(t.repeat ? ['repeat'] : [])] : [])];
      const was = Object.fromEntries(keys.map((k) => [k, k === 'fields' ? fieldMap(t, Object.keys(body.set.fields)) : valueOf(t, k)]));
      const set = { ...d.ruled?.was, ...was };
      if (d.ruled?.was?.fields || was.fields) set.fields = { ...d.ruled?.was?.fields, ...was.fields };
      return { id: d.id, set, section_id: body.section_id ? t.section_id : d.ruled?.section_id || undefined };
    });
    // Last first, so that the task each one goes in front of is already back in its place.
    if (order.length) items.sort((a, b) => order.findIndex((t) => t.id === b.id) - order.findIndex((t) => t.id === a.id)).forEach((x) => { const at = order.findIndex((t) => t.id === x.id); x.before_id = order.slice(at + 1).find((t) => t.section_id === x.section_id)?.id; });
    const u = await api('POST', '/tasks/bulk', { items, undo: true });
    if (u.failed.length) throw new Error(`${u.failed.length} of ${items.length} tasks could not be put back: ${u.failed[0].why}`);
    return u;
  } }, !r.warning);
}
function bulkBar() {
  const rows = picks(), none = !rows.length, p = S.route.page === 'p' ? S.data.project : null, teams = [...new Set(rows.map((t) => t.team_id || p?.team_id))], team = teams.length === 1 ? teamOf(teams[0]) : null;
  const drop = (label, options, run) => h('select', { 'aria-label': label, disabled: none, onchange: (e) => { const v = e.target.value; e.target.value = '-'; if (v !== '-') run(v); } }, h('option', { value: '-' }, label), options.map(([v, l]) => h('option', { value: String(v) }, l)));
  const set = (k) => (v) => bulk({ set: { [k]: v || null } });
  const due = () => dialog(`Due date for ${plural(rows.length, 'task')}`, { due: field('Due date (empty for none)', { type: 'date', value: today() }) }, 'Set due date', async (v) => { closeModal(); await bulk({ set: { due: v.due || null } }); });
  const label = () => dialog(`Labels for ${plural(rows.length, 'task')}`, { add: field('Add label', { maxlength: 30, list: 'bulklabels' }), drop: field('Remove label', { maxlength: 30, list: 'bulklabels' }) }, 'Save', async (v) => {
    if (!v.add.trim() && !v.drop.trim()) throw new Error('Type a label first.');
    closeModal(); await bulk({ add_label: v.add.trim() || undefined, remove_label: v.drop.trim() || undefined });
  }, { note: h('datalist', { id: 'bulklabels' }, [...new Set(rows.flatMap(labelNames).concat(team?.labels || []))].map((l) => h('option', { value: l }))) });
  const custom = (id) => {
    const f = S.data.fields.find((x) => x.id === Number(id)), el = f.type === 'choice' ? choice(f.name, [['', 'Not set'], ...f.options.map((o) => [o.id, o.name])]) : f.type === 'check' ? choice(f.name, [['1', 'Yes'], ['', 'No']], '1') : field(f.name, { type: { number: 'number', date: 'date' }[f.type] || 'text', step: 'any', maxlength: 500 });
    dialog(`${f.name} for ${plural(rows.length, 'task')}`, { value: el }, 'Save', async (v) => { closeModal(); await bulk({ set: { fields: { [f.id]: v.value || null } } }); });
  };
  const tops = rows.filter((t) => !t.parent_id);
  return h('div.bulk', { role: 'toolbar', 'aria-label': 'Change the selected tasks' }, h('b', {}, `${rows.length} selected`),
    h('button.link', { onclick: () => { document.querySelectorAll('.main [data-pick]').forEach((x) => S.picked.add(Number(x.dataset.pick))); render(); } }, 'All'), none ? null : h('button.link', { onclick: () => { S.picked.clear(); render(); } }, 'None'),
    h('button.btn', { disabled: none, onclick: () => bulk({ set: { completed: true } }, 'completed') }, 'Complete'),
    drop('Assign to', team ? [['', 'Nobody'], ...team.members.map((m) => [m.id, m.name])] : [['-', 'Choose tasks from one team']], (v) => bulk({ set: { assignee_id: Number(v) || null } })),
    h('button.btn', { disabled: none, onclick: due }, 'Due date'), drop('Priority', [['high', 'High'], ['medium', 'Medium'], ['low', 'Low'], ['', 'None']], set('priority')),
    h('button.btn', { disabled: none, onclick: label }, 'Labels'),
    p ? drop('Section', S.data.sections.map((s) => [s.id, s.name]), (v) => bulk({ section_id: Number(v) }, 'moved')) : null,
    p && S.data.fields.length ? drop('Custom field', S.data.fields.map((f) => [f.id, f.name]), custom) : null,
    team && tops.length ? drop('Move to project', team.projects.filter((x) => !x.archived && x.id !== p?.id).map((x) => [x.id, x.name]), (v) => { S.picked.clear(); moveTo(team.projects.find((x) => x.id === Number(v)), tops.map((t) => t.id)); }) : null,
    h('button.btn.bad', { disabled: none, onclick: () => ask(`Delete ${plural(rows.length, 'task')}?`, 'They stay in the trash for 30 days, with their comments and files.', 'Delete', async () => { await bulk({ remove: true }, 'moved to the trash'); }) }, 'Delete'),
    h('span.grow1'), h('button.btn', { onclick: () => { stopPicking(); render(); } }, 'Done'));
}

// ---------- every project at a glance ----------
function overviewPage() {
  const by = store.get('overviewBy', 'name'), rows = [...S.data], t0 = today(), last = '9999';
  const sort = { name: (a, b) => a.name.localeCompare(b.name), overdue: (a, b) => b.overdue - a.overdue, next: (a, b) => (a.next?.due || last).localeCompare(b.next?.due || last), open: (a, b) => b.total - b.done - (a.total - a.done), active: (a, b) => (b.active || '').localeCompare(a.active || '') }[by];
  rows.sort((a, b) => sort(a, b) || a.name.localeCompare(b.name));
  const sum = (f) => rows.reduce((n, p) => n + f(p), 0), tile = (label, n, warn) => h('div.tile', {}, h('span', {}, label), h('b', { class: warn ? 'warn' : '' }, n, warn ? h('small', {}, ' !') : null));
  const many = S.me.teams.length > 1;
  return h('main.main', { 'data-scroll': 'overview' }, h('div.head', {}, h('h1', {}, 'Projects'), h('span.grow1'), h('label.check', {}, 'Sort by', h('select.auto', { 'aria-label': 'Sort projects', onchange: (e) => { store.set('overviewBy', e.target.value); render(); } },
    [['name', 'Name'], ['overdue', 'Most overdue'], ['next', 'Next deadline'], ['open', 'Most open tasks'], ['active', 'Latest activity']].map(([v, l]) => h('option', { value: v, selected: v === by }, l))))),
  rows.length ? [h('div.tiles', {}, tile('Projects', rows.length), tile('Open tasks', sum((p) => p.total - p.done)), tile('Overdue', sum((p) => p.overdue), sum((p) => p.overdue) > 0), tile('Estimated work left', hours(sum((p) => p.left_minutes)))),
    h('div.tablewrap', {}, h('table.table', {}, h('thead', {}, h('tr', {}, ['Project', 'Progress', 'Open', 'Overdue', 'Next deadline', 'Work left', 'Time logged', 'Status', 'Last activity'].map((x) => h('th', { scope: 'col' }, x)))),
      h('tbody', {}, rows.map((p) => {
        const pct = p.total ? Math.round((p.done / p.total) * 100) : 0, fill = h('i'); fill.style.width = `${pct}%`;
        return h('tr', {}, h('th', { scope: 'row' }, h('a', { href: `#/p/${p.id}/${store.get('view', 'list')}` }, h('i.dot', { class: `c-${p.color}` }), p.name), many ? h('small', {}, p.team) : null),
          h('td', {}, p.total ? h('div.prog', { title: `${p.done} of ${p.total} tasks done` }, h('span.meter', {}, fill), h('small', {}, `${pct}%`)) : h('small', {}, 'No tasks')),
          h('td.num', {}, p.total - p.done), h('td.num', { class: p.overdue ? 'late' : '' }, p.overdue || ''),
          h('td', {}, p.next ? h('a.plain', { href: `#/p/${p.id}/list/${p.next.id}`, title: p.next.title }, h('b', {}, p.next.due === t0 ? 'Today' : dueLabel(p.next.due)), h('small', {}, p.next.title)) : null),
          h('td.num', {}, p.left_minutes ? hours(p.left_minutes) : ''), h('td.num', {}, p.tracked ? hours(p.tracked) : ''),
          h('td', {}, p.status ? h('a.chip', { class: `st-${p.status.status}`, href: `#/report/p${p.id}/${p.status.week}`, title: `From the week of ${longDay(p.status.week)}` }, STATUS[p.status.status]) : null), h('td', {}, h('small', {}, p.active ? ago(p.active) : '')));
      }))))] : h('div.empty', {}, h('h2', {}, 'No projects yet'), h('p', {}, 'Create one with the + beside your team’s name.')));
}

// ---------- activity ----------
function described(x) {
  const q = (v) => h('b', {}, v), date = (d) => dayWord(d), from = (what, a, b, show = (v) => v) => (b ? [`${a ? 'changed' : 'set'} ${what}${a ? ` from ${show(a)}` : ''} to `, q(show(b))] : [`cleared ${what}`]);
  const list = (v) => JSON.parse(v || '[]');
  if (x.what.startsWith('field:')) return from(x.what.slice(6), x.old, x.new, (v) => (/^\d{4}-\d\d-\d\d$/.test(v) ? date(v) : v));
  return ({
    added: () => ['added this task'], commented: () => ['commented: ', h('span', {}, `“${x.new}${x.new?.length === 200 ? '…' : ''}”`)], title: () => [`renamed this from “${x.old}” to `, q(`“${x.new}”`)], notes: () => ['changed the description'], completed: () => ['completed this'], reopened: () => ['reopened this'],
    priority: () => from('the priority', x.old, x.new), estimate: () => from('the estimate', x.old, x.new, (v) => hours(Number(v))), start: () => from('the start date', x.old, x.new, date), due: () => from('the due date', x.old, x.new, date),
    repeat: () => (x.new ? ['made this repeat ', q(REPEAT.find(([v]) => v === x.new)?.[1].toLowerCase() || x.new)] : ['stopped this repeating']), assignee_id: () => (x.new ? ['assigned this to ', q(x.new)] : [`removed ${x.old || 'the assignee'} from this`]),
    section: () => [`moved this from ${x.old || 'a deleted section'} to `, q(x.new)], project_id: () => [`moved this from ${x.old || 'a deleted project'} to `, q(x.new)],
    labels: () => { const a = list(x.old), b = list(x.new), more = b.filter((l) => !a.includes(l)), less = a.filter((l) => !b.includes(l)); return [more.length ? ['added ', q(more.join(', '))] : null, more.length && less.length ? ' and ' : null, less.length ? ['removed ', q(less.join(', '))] : null, ` as ${more.length + less.length === 1 ? 'a label' : 'labels'}`]; },
  }[x.what] || (() => [`changed ${x.what}`]))();
}
const doer = (x) => (x.how === 'rule' ? (x.who ? `A rule, after a change by ${x.who},` : 'A rule') : x.how === 'github' ? 'GitHub' : x.how === 'form' ? 'The request form' : x.who || 'TaskTracker');
const historyRow = (x, withTask) => h('div.act', {}, withTask ? h('a', { href: `#/p/${x.project_id}/history/${x.task_id}` }, x.task) : null, h('p', {}, `${doer(x)} `, described(x)), h('small', {}, ago(x.at)));
function historyList(rows) {
  if (!rows.length) return h('p.hint', {}, 'Nothing yet.');
  const days = new Map();
  for (const x of rows) { const d = iso(new Date(x.at)); days.set(d, [...(days.get(d) || []), x]); }
  return h('div.narrowbox', {}, [...days].map(([d, list]) => h('section.box', {}, h('h2', {}, dueLabel(d)), list.map((x) => historyRow(x, true)))), h('p.hint', {}, 'Shows the latest 300 changes. Changes to tasks are recorded from 17 December 2026.'));
}

// ---------- time ----------
const since = (t) => { const m = Math.max(0, Math.floor((Date.now() - Date.parse(t)) / 60000)); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; };
setInterval(() => { for (const e of document.querySelectorAll('[data-since]')) e.textContent = since(e.dataset.since); }, 10000);
const logged = (s) => (!s ? '' : s.minutes ? `${hours(s.minutes)} logged on “${s.title}”.${s.minutes > 600 ? ' That is a long time, so check it and edit it if the timer was left running.' : ''}` : 'Timer stopped. It ran only a few seconds, so nothing was logged.');
async function timer(t) {
  const r = await act(() => (t ? api('POST', `/tasks/${t.id}/timer`) : api('DELETE', '/timer')));
  if (r) toast(t ? `Timer started.${r.stopped ? ` ${logged(r.stopped)}` : ''}` : logged(r.stopped) || 'No timer was running.');
}
const timerChip = () => { const m = S.me.timer; return m ? h('div.timer', {}, h('a', { href: `#/p/${m.project_id}/list/${m.id}`, title: m.title }, h('b', { 'data-since': m.started }, since(m.started)), h('span', {}, m.title)), h('button.btn', { onclick: () => timer(null) }, 'Stop')) : null; };
function timeDialog(t, e, start = {}) {
  dialog(e ? 'Edit time' : `Add time to “${t.title}”`, { minutes: field('Time', { value: e || start.minutes ? hours((e || start).minutes) : '', placeholder: 'Such as 2h or 30m', maxlength: 20 }), day: field('Day', { type: 'date', value: e?.day || start.day || today() }), note: field('Note (optional)', { value: e?.note || '', maxlength: 500 }) }, e ? 'Save' : 'Add time', (v) => {
    const body = { ...v, minutes: minutes(v.minutes) || 0 };
    return e ? api('PATCH', `/time/${e.id}`, body) : api('POST', `/tasks/${t.id}/time`, body);
  }, { done: e ? 'Time changed' : 'Time added' });
}
function timeEditor(t, p, time, timing) {
  const on = S.me.timer?.id === t.id, est = t.sub_estimate || t.estimate, over = est && t.tracked > est, others = timing.filter((u) => u.id !== S.me.user.id);
  return [h('h3', {}, 'Time'), t.tracked || est ? h('p', { class: over ? 'late' : '' }, `${hours(t.tracked)} logged${est ? ` of ${hours(est)} estimated` : ''}${t.subtasks ? ', including subtasks' : ''}`) : null,
    h('div.actions.tight', {}, t.completed && !on ? null : h('button.btn', { class: on ? 'good' : '', onclick: () => timer(on ? null : t) }, on ? ['Stop timer ', h('span', { 'data-since': S.me.timer.started }, since(S.me.timer.started))] : 'Start timer'), h('button.btn', { onclick: () => timeDialog(t) }, 'Add time')),
    others.length ? h('p.hint', {}, `${others.map((u) => u.name).join(' and ')} ${others.length === 1 ? 'is' : 'are'} working on this now.`) : null,
    time.map((e) => h('div.need', {}, h('b', {}, hours(e.minutes)), h('span.grow1', {}, `${e.who}, ${dayWord(e.day)}`, e.note ? h('small', {}, ` ${e.note}`) : null), e.user_id === S.me.user.id || p.role === 'admin' ? [h('button.link', { 'aria-label': `Edit ${hours(e.minutes)} by ${e.who}`, onclick: () => timeDialog(t, e) }, 'Edit'), h('button.link', { 'aria-label': `Delete ${hours(e.minutes)} by ${e.who}`, onclick: () => act(() => api('DELETE', `/time/${e.id}`)) }, 'Delete')] : null))];
}
const dayPlus = (d, n) => iso(new Date(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8)) + n));
// The period the Time page shows: a week from Monday, or a calendar month.
function periodOf(r) {
  const d = r.day || today();
  if (r.span === 'month') { const from = `${d.slice(0, 7)}-01`, next = iso(new Date(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 1)); return { from, to: dayPlus(next, -1), next, prev: `${dayPlus(from, -1).slice(0, 7)}-01` }; }
  const from = dayPlus(d, -((new Date(`${d}T12:00`).getDay() + 6) % 7)); return { from, to: dayPlus(from, 6), next: dayPlus(from, 7), prev: dayPlus(from, -7) };
}
function saveCsv(name, rows) {
  // A cell that starts like a formula would run when the file is opened.
  const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`; return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const a = h('a', { href: URL.createObjectURL(new Blob([`﻿${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`], { type: 'text/csv' })), download: name });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function timePage(r) {
  const { rows } = S.data, p = periodOf(r), week = r.span !== 'month', names = [...new Set(rows.flatMap((x) => x.fields.map((f) => f.name)))].sort(), keys = [['task', 'Task'], ['project', 'Project'], ...(r.who === 'all' ? [['person', 'Person']] : []), ...names.map((n) => [`f:${n}`, n])];
  const by = keys.some(([k]) => k === store.get('timeBy', 'task')) ? store.get('timeBy', 'task') : 'task', groups = new Map();
  for (const x of rows) {
    const label = by === 'task' ? x.task : by === 'project' ? x.project : by === 'person' ? x.who : x.fields.find((f) => f.name === by.slice(2))?.text || `No ${by.slice(2)}`, key = by === 'task' ? x.task_id : by === 'project' ? x.project_id : label;
    const g = groups.get(key) || { label, x, days: {}, total: 0 }; groups.set(key, g); g.total += x.minutes; g.days[x.day] = (g.days[x.day] || 0) + x.minutes;
  }
  const list = [...groups.values()].sort((a, b) => b.total - a.total), days = week ? [0, 1, 2, 3, 4, 5, 6].map((n) => dayPlus(p.from, n)) : [], all = (f) => list.reduce((n, g) => n + f(g), 0), at = (span, day, who = r.who) => `#/time/${span}/${day}/${who}`, short = (m) => (m ? hours(m) : '');
  const title = week ? `${longDay(p.from)} to ${longDay(p.to)}` : new Date(`${p.from}T12:00`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  return h('main.main', { 'data-scroll': 'time' }, h('div.head', {}, h('h1', {}, 'Time'), h('div.tabs', {}, [['week', 'Week'], ['month', 'Month']].map(([v, l]) => h('a', { href: at(v, r.day || today()), class: (v === 'week') === week ? 'on' : '' }, l))), h('div.tabs', {}, [['me', 'Me'], ['all', 'Everyone']].map(([v, l]) => h('a', { href: at(r.span, p.from, v), class: r.who === v ? 'on' : '' }, l))),
    h('span.grow1'), rows.length ? h('button.btn', { onclick: () => saveCsv(`time-${p.from}-to-${p.to}.csv`, [['Day', 'Person', 'Project', 'Parent task', 'Task', 'Hours', 'Note', ...names], ...rows.map((x) => [x.day, x.who, x.project, x.parent, x.task, (x.minutes / 60).toFixed(2), x.note, ...names.map((n) => x.fields.find((f) => f.name === n)?.text)])]) }, 'Download CSV') : null),
  h('div.gbar', {}, h('a.btn', { href: at(r.span, p.prev), 'aria-label': 'Earlier' }, '‹'), h('b', {}, title), h('a.btn', { href: at(r.span, p.next), 'aria-label': 'Later' }, '›'), h('label.check', {}, 'Group by', h('select.auto', { 'aria-label': 'Group time by', onchange: (e) => { store.set('timeBy', e.target.value); render(); } }, keys.map(([v, l]) => h('option', { value: v, selected: v === by }, l))))),
  rows.length ? h('div.tablewrap', {}, h('table.table', {}, h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, keys.find(([k]) => k === by)[1]), days.map((d) => h('th.num', { scope: 'col', class: d === today() ? 'now' : '' }, new Date(`${d}T12:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' }))), h('th.num', { scope: 'col' }, 'Total'))),
    h('tbody', {}, list.map((g) => h('tr', {}, h('th', { scope: 'row' }, by === 'task' ? [h('a', { href: `#/p/${g.x.project_id}/list/${g.x.task_id}` }, g.label), h('small', {}, g.x.parent ? `${g.x.project}: ${g.x.parent}` : g.x.project)] : by === 'project' ? h('a', { href: `#/p/${g.x.project_id}/list` }, h('i.dot', { class: `c-${g.x.project_color}` }), g.label) : g.label), days.map((d) => h('td.num', {}, short(g.days[d]))), h('td.num', {}, h('b', {}, hours(g.total)))))),
    h('tfoot', {}, h('tr', {}, h('th', { scope: 'row' }, 'Total'), days.map((d) => h('td.num', {}, short(all((g) => g.days[d] || 0)))), h('td.num', {}, h('b', {}, hours(all((g) => g.total))))))))
    : h('div.empty', {}, h('h2', {}, 'No time logged'), h('p', {}, 'Open a task and click Start timer or Add time.')), r.who === 'me' ? trackerBox() : null);
}

// ---------- the TimeTracker app ----------
const trackerLink = (label = 'Open TimeTracker') => h('a.btn', { href: S.me.timetracker.url, target: '_blank', rel: 'noreferrer' }, label);
async function loadTracker(day) {
  S.tracker = { day, busy: true }; render();
  try { const d = await api('GET', `/timetracker?day=${day}`); if (S.tracker.day === day) S.tracker = { day, d }; } catch (e) { if (S.tracker.day === day) S.tracker = { day, error: e.message }; }
  render();
}
function connectTracker() {
  const { url, login } = S.me.timetracker;
  dialog('Connect TimeTracker', { login: field('TimeTracker username', { value: login || '', maxlength: 100 }), password: field('TimeTracker password', { type: 'password' }) }, 'Connect', async (v) => { await api('PUT', '/timetracker', v); S.tracker = null; }, { done: 'TimeTracker connected',
    note: h('p', {}, `The same username and password you use at ${url}. They are checked, then kept encrypted on this server. Only you see what is read with them.`), extra: login ? [{ label: 'Disconnect', run: async () => { await api('DELETE', '/timetracker'); S.tracker = null; } }] : [] });
}
function trackerBox() {
  const { url, login } = S.me.timetracker, x = S.tracker;
  if (!url) return S.me.user.is_admin ? h('p.hint', {}, 'You can link your TimeTracker app here. Set its address on the ', h('a', { href: '#/admin' }, 'Site admin'), ' page.') : null;
  if (login && !x) setTimeout(() => { if (!S.tracker) loadTracker(today()); });
  const log = async (p) => {
    let tasks;
    try { const d = await api('GET', `/projects/${p.id}`); tasks = [...d.tasks, ...d.subtasks].filter((t) => !t.completed); } catch (e) { return toast(e.message, true); }
    if (!tasks.length) return toast(`${p.name} has no open tasks to log time on.`, true);
    dialog(`Log time on ${p.name}`, { task: choice('Task', tasks.map((t) => [t.id, t.parent ? `${t.parent}: ${t.title}` : t.title])), minutes: field('Time', { value: hours(Math.max(1, p.minutes - p.logged)), maxlength: 20 }), note: field('Note (optional)', { maxlength: 500 }) }, 'Log time', async (v) => { await api('POST', `/tasks/${v.task}/time`, { day: x.day, minutes: minutes(v.minutes) || 0, note: v.note }); loadTracker(x.day); }, { done: 'Time added' });
  };
  return h('section.box.narrowbox.tracker', {}, h('div.boxhead', {}, h('h2', {}, 'From TimeTracker'), h('span', {}, trackerLink(), login ? [' ', h('button.btn', { onclick: connectTracker }, 'Login')] : null)),
    !login ? [h('p', {}, 'TimeTracker records the programs and websites you use. Connect it to see your day here and turn it into logged time.'), h('button.primary', { onclick: connectTracker }, 'Connect TimeTracker')]
      : [h('div.gbar', {}, h('input.auto', { type: 'date', key: 'trackerday', value: x?.day || today(), max: today(), 'aria-label': 'Day to show', onchange: (e) => e.target.value && loadTracker(e.target.value) }), x?.d ? h('span', {}, `${hours(x.d.minutes)} active${x.d.apps.length ? `. Most used: ${x.d.apps.slice(0, 4).map((a) => `${a.name} ${hours(a.minutes)}`).join(', ')}` : ''}`) : null),
        !x || x.busy ? h('p.hint', {}, 'Loading…') : x.error ? h('p.late', {}, x.error) : !x.d.minutes ? h('p.hint', {}, 'Nothing was recorded on this day.')
          : x.d.projects.length ? x.d.projects.map((p) => h('div.line', {}, h('i.dot', { class: `c-${p.color}` }), h('span.grow1', {}, h('b', {}, `${p.name}: ${hours(p.minutes)}`), p.logged ? h('small', {}, `${hours(p.logged)} already logged`) : null, h('small', {}, p.titles.join(' | '))), h('button.btn', { onclick: () => log(p) }, 'Log time')))
            : h('p.hint', {}, 'None of it matched a project.'), h('p.hint', {}, 'Windows count for a project when their title has the project’s or its repository’s name.')]);
}

// ---------- import ----------
// Reads comma, semicolon or tab separated text, with quotes the way spreadsheets write them.
function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const line = text.split(/\r?\n/, 1)[0].replace(/"[^"]*"/g, ''), sep = [',', ';', '\t'].sort((a, b) => line.split(b).length - line.split(a).length)[0];
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c; } else if (c === '"' && !cell) quoted = true;
    else if (c === sep) { row.push(cell); cell = ''; } else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim()));
}
const IMPORTS = [['title', 'Task name', /^(task ?name|name|title|task|summary|subject)$/i], ['section', 'Section', /^(section(\/column)?|column|status|list|stage)$/i], ['assignee', 'Assignee name', /^(assignee|assigned to|owner)$/i], ['email', 'Assignee email', /^(assignee email|email)$/i], ['start', 'Start date', /^start( date)?$/i], ['due', 'Due date', /^(due( date)?|deadline)$/i],
  ['priority', 'Priority', /^priority$/i], ['labels', 'Labels', /^(labels?|tags?)$/i], ['notes', 'Description', /^(notes|description|details|body)$/i], ['estimate', 'Estimate in hours', /^(estimate|estimated hours|hours)$/i], ['completed', 'Completed', /^(completed( at)?|done|complete)$/i], ['parent', 'Parent task', /^parent( task)?$/i]];
function importTasks(p) {
  const file = field('CSV file', { type: 'file', accept: '.csv,.tsv,.txt,text/csv' });
  modal('Import tasks', h('p', {}, 'In Asana, open the project’s menu and choose Export, then CSV. In Excel or Google Sheets, save or download the sheet as CSV. The first row must hold the column names.'), fieldRows({ file }), h('div.actions', {}, h('button.btn', { onclick: closeModal }, 'Cancel')));
  file.el.onchange = async () => {
    const f = file.el.files[0]; if (!f) return;
    if (f.size > 10e6) return toast('That file is larger than 10 MB.', true);
    const rows = parseCsv(await f.text()), names = (rows.shift() || []).map((n) => n.trim());
    if (!rows.length) return toast('That file has no rows under its column names.', true);
    if (rows.length > 2000) return toast('You can import up to 2,000 rows at a time. Split the file and import each part.', true);
    const used = new Set(), guess = (n) => { const hitAt = IMPORTS.find(([k, , re]) => !used.has(k) && re.test(n))?.[0] || (() => { const x = S.data.fields.find((y) => y.name.toLowerCase() === n.toLowerCase()); return x && !used.has(`f${x.id}`) ? `f${x.id}` : ''; })(); if (hitAt) used.add(hitAt); return hitAt; };
    const options = [['', 'Skip this column'], ...IMPORTS, ...S.data.fields.map((x) => [`f${x.id}`, `Field: ${x.name}`]), ['new', 'New text field']];
    const picks1 = names.map((n, i) => ({ n, el: h('select', { 'aria-label': `What ${n || `column ${i + 1}`} holds` }, options.map(([v, l]) => h('option', { value: v }, l))), eg: rows.map((r) => (r[i] || '').trim()).find(Boolean) || '' }));
    for (const x of picks1) x.el.value = guess(x.n);
    const order = choice('Dates such as 3/4/2026 mean', [['', 'March 4 (month first)'], ['1', '3 April (day first)']], new Intl.DateTimeFormat().formatToParts()[0].type === 'day' ? '1' : '');
    modal(`Import ${plural(rows.length, 'row')} into ${p.name}`, h('p', {}, 'Choose what each column holds.'), form({ order }, 'Import', async (v) => {
      const r = await api('POST', `/projects/${p.id}/import`, { columns: picks1.map((x) => x.el.value), names, rows: rows.map((x) => names.map((_, i) => x[i] || '')), day_first: !!v.order });
      closeModal(); await refresh();
      const left = Object.entries(r.skipped).map(([what, n]) => `${what[0].toUpperCase()}${what.slice(1)}: ${n}`);
      canUndo({ what: `${plural(r.ids.length, 'task')} imported.`, run: async () => { for (let i = 0; i < r.ids.length; i += 500) await api('POST', '/tasks/bulk', { ids: r.ids.slice(i, i + 500), remove: true }); } }, true);
      if (left.length) modal('Import finished', h('p', {}, `${plural(r.ids.length, 'task')} imported. These parts could not be read and were left out:`), h('ul', {}, left.map((l) => h('li', {}, l))), h('div.actions', {}, h('button.primary', { onclick: closeModal }, 'OK')));
    }, { cancel: true, note: [h('div.maps', {}, picks1.map((x) => h('label.line', {}, h('span.grow1', {}, h('b', {}, x.n || 'No name'), h('small', {}, x.eg.slice(0, 80))), x.el))), h('p.hint', {}, 'Sections that do not exist are created. Rules do not run and nobody is notified.')] })).classList.add('wide');
  };
}

// ---------- calendar feed ----------
function feedDialog() {
  const token = S.me.feed, make = async (off) => { try { await api('POST', '/me/feed', { off }); await refresh(); if (off) { closeModal(); toast('Calendar link turned off'); } else feedDialog(); } catch (e) { toast(e.message, true); } };
  const line = (label, url) => h('div.field', {}, h('label', {}, label, h('input', { value: url, readonly: true, onfocus: (e) => e.target.select() })), h('button.link', { onclick: () => copy(url) }, 'Copy link'));
  const base = `${location.origin}/calendar/${token}.ics`;
  modal('Calendar link', h('p', {}, 'See due dates in your own calendar app. Add the link there as a subscribed calendar, and it keeps itself up to date.'),
    token ? [line('Tasks assigned to you', base), line('Every task you can see', `${base}?all=1`), h('p.hint', {}, 'Anyone with a link can read those tasks, so keep it private. The calendar app has to be able to reach this server, which online calendars such as Google’s cannot do while it is only on your own network.'),
      h('div.actions', {}, h('button.btn', { onclick: () => make(false) }, 'Replace link'), h('button.btn.bad', { onclick: () => make(true) }, 'Turn off'), h('button.btn', { onclick: closeModal }, 'Close'))]
      : h('div.actions', {}, h('button.primary', { onclick: () => make(false) }, 'Create link'), h('button.btn', { onclick: closeModal }, 'Cancel')));
}

// ---------- guests ----------
const CAN = [['view', 'Can see it'], ['comment', 'Can see it and comment']];
async function shareDialog(p) {
  let d; try { d = await api('GET', `/projects/${p.id}/guests`); } catch (e) { return toast(e.message, true); }
  const redo = async (fn) => { await act(fn); shareDialog(p); }, send = async (v) => { const r = await api('POST', `/projects/${p.id}/guests`, v); setTimeout(() => showLink(`Invite for ${v.email}`, `Send this link to ${v.email}. It works once, expires in ${r.days} days, and is only shown now.`, r.path)); };
  modal(`Share ${p.name} with a guest`, h('p', {}, 'Guests see only this project: its tasks, descriptions, comments and files. They do not see custom fields, estimates, time, GitHub details, activity or anything else in your team.'),
    d.guests.map((g) => h('div.line', {}, h('span.grow1', {}, h('b', {}, g.name), h('small', {}, g.email)), h('select', { 'aria-label': `Access for ${g.name}`, onchange: (e) => redo(() => api('PATCH', `/projects/${p.id}/guests/${g.id}`, { can: e.target.value })) }, CAN.map(([v, l]) => h('option', { value: v, selected: v === g.can }, l))), h('button.link.bad', { 'aria-label': `Remove ${g.name}`, onclick: () => redo(() => api('DELETE', `/projects/${p.id}/guests/${g.id}`)) }, 'Remove'))),
    d.invites.map((i) => h('div.line', {}, h('span.grow1', {}, h('b', {}, i.email), h('small', {}, `Invited, link expires ${new Date(i.expires).toLocaleDateString()}`)), h('button.link', { onclick: () => send({ email: i.email, can: i.can }).catch((e) => toast(e.message, true)) }, 'New link'), h('button.link.bad', { onclick: () => redo(() => api('DELETE', `/invites/${i.id}`)) }, 'Cancel'))),
    h('h3', {}, 'Invite a guest'), form({ email: field('Their email', { type: 'email' }), can: choice('Access', CAN, 'comment') }, 'Create invite link', async (v) => { await send(v); closeModal(); }, { cancel: true }));
}
const isGuest = () => !S.me.teams.length && S.me.guest.length > 0;
const guestHome = () => h('main.main.narrow', {}, h('div.head', {}, h('h1', {}, `Welcome, ${S.me.user.name.split(' ')[0]}`)), h('section.box', {}, h('h2', {}, 'Shared with you'), S.me.guest.map((p) => h('div.line', {}, h('i.dot', { class: `c-${p.color}` }), h('a.grow1', { href: `#/p/${p.id}/list` }, p.name), h('small', {}, CAN.find(([v]) => v === p.can)[1])))));
const guestRow = (t) => h('div.row', { class: `${t.completed ? 'isdone' : ''} ${route().task === t.id ? 'sel' : ''}`, onclick: () => openTask(t) }, h('span.mark', { title: t.completed ? 'Completed' : 'Open' }, t.completed ? '✓' : ''), h('button.title', { key: `row${t.id}`, onclick: (e) => { e.stopPropagation(); openTask(t); } }, t.title),
  h('span.chips', {}, chips(t)), t.due ? h('span.due', { class: !t.completed && t.due < today() ? 'late' : '' }, dueLabel(t.due)) : null, t.assignee ? h('span.avatar.small', { title: t.assignee }, initials(t.assignee)) : null);
function guestPage() {
  const { project: p, sections, tasks, subtasks } = S.data, alive = (t) => S.showDone || !t.completed;
  return h('main.main', { 'data-scroll': `main${p.id}list` }, h('div.head', {}, h('i.dot.big', { class: `c-${p.color}` }), h('h1', {}, p.name), h('span.chip', {}, 'Shared with you'), h('span.grow1'), doneToggle(),
    h('button.btn', { onclick: () => ask(`Leave ${p.name}?`, 'You will no longer see this project. Someone from the team can invite you again.', 'Leave project', async () => { const r = await api('DELETE', `/projects/${p.id}/guests/${S.me.user.id}`); history.replaceState(null, '', '#/home'); return r; }) }, 'Leave')), p.description ? h('p.desc', {}, p.description) : null,
  sections.map((s) => { const list = tasks.filter((t) => t.section_id === s.id && alive(t)); return h('section.group', {}, h('div.sechead', {}, h('h2', {}, s.name, h('small', {}, list.length))), list.map((t) => [guestRow(t), h('div.subrows', {}, subtasks.filter((x) => x.parent_id === t.id && alive(x)).map(guestRow))])); }));
}
function guestPanel({ task: t, project: p, parent, subtasks, comments, files }) {
  const send = () => { const box = $(`[data-key=comment${t.id}]`), body = box.value.trim(); if (body) act(async () => { const r = await api('POST', `/tasks/${t.id}/comments`, { body }); const b = $(`[data-key=comment${t.id}]`); if (b) b.value = ''; return r; }); }, prop = (l, v) => (v ? h('div.prop', {}, h('span', {}, l), v) : null);
  return h('aside.panel', { 'data-scroll': `panel${t.id}`, 'aria-label': 'Task details' }, h('div.panelbar', {}, h('span.chip', {}, t.completed ? '✓ Completed' : 'Open'), h('span.grow1'), h('button.icon', { 'aria-label': 'Close task', title: 'Close (Esc)', onclick: () => go(taskHash(null)) }, '✕')),
    parent ? h('button.link', { onclick: () => go(taskHash(parent.id)) }, `← ${parent.title}`) : null, h('h2.gtitle', {}, t.title), prop('Assignee', t.assignee), prop('Section', t.section), prop('Start date', t.start && dueLabel(t.start)), prop('Due date', t.due && dueLabel(t.due)), prop('Priority', t.priority && t.priority[0].toUpperCase() + t.priority.slice(1)), prop('Labels', labelNames(t).join(', ')),
    t.notes ? [h('h3', {}, 'Description'), h('p.gnotes', {}, t.notes)] : null, subtasks.length ? [h('h3', {}, 'Subtasks'), subtasks.map(guestRow)] : null,
    files.length ? [h('h3', {}, 'Files'), files.map((f) => h('div.file', {}, h('span.ext', {}, (f.name.split('.').pop() || 'file').slice(0, 4)), h('div.grow1', {}, h('a', { href: `/api/files/${f.id}`, download: f.name }, f.name), h('small', {}, sizeOf(f.size)))))] : null,
    h('h3', {}, 'Comments'), comments.length ? comments.map((c) => h('div.comment', {}, h('span.avatar.small', {}, initials(c.author || '?')), h('div.grow1', {}, h('b', {}, c.author || 'Former member'), h('small', {}, ago(c.created)), c.user_id === S.me.user.id ? h('button.link', { onclick: () => act(() => api('DELETE', `/comments/${c.id}`)) }, 'Delete') : null, h('p', {}, withMentions(c.body, c.at))))) : h('p.hint', {}, 'No comments yet.'),
    p.can === 'comment' ? [h('textarea.grow', { key: `comment${t.id}`, 'data-draft': '1', rows: 2, maxlength: '10000', placeholder: 'Write a comment', 'aria-label': 'Comment', oninput: (e) => grow(e.target) }), h('button.btn', { onclick: send }, 'Post comment')] : null);
}

// ---------- request forms ----------
async function formDialog(p) {
  let f; try { ({ form: f } = await api('GET', `/projects/${p.id}/form`)); } catch (e) { return toast(e.message, true); }
  const admin = p.role === 'admin', url = f && `${location.origin}/#/request/${f.token}`, link = f?.active ? h('div.field', {}, h('label', {}, 'Link to the form', h('input', { value: url, readonly: true, onfocus: (e) => e.target.select() })), h('button.link', { type: 'button', onclick: () => copy(url) }, 'Copy link')) : null;
  const about = h('p', {}, 'Anyone with the link can send a request, without an account. Each one becomes a task here. The link works for people who can reach this server.');
  if (!admin) return modal('Request form', about, link || h('p.hint', {}, 'The form is off. A team admin can turn it on.'), h('div.actions', {}, h('button.btn', { onclick: closeModal }, 'Close')));
  const fields = { active: field('The form is open', { type: 'checkbox', checked: f ? !!f.active : true }), title: field('Title', { value: f?.title || `Send a request to ${p.name}`, maxlength: 120 }), intro: field('Introduction (optional)', { value: f?.intro || '', rows: 3, maxlength: 2000 }),
    section_id: choice('Put requests in', [['', 'The first section'], ...S.data.sections.map((s) => [s.id, s.name])], f?.section_id || ''), label: field('Label them (optional)', { value: f ? f.label || '' : 'request', maxlength: 30 }), tell_id: choice('Tell', [['', 'Nobody'], ...teamOf(p.team_id).members.map((m) => [m.id, m.name])], f ? f.tell_id || '' : S.me.user.id) };
  const save = (v, more) => api('PUT', `/projects/${p.id}/form`, { ...v, section_id: Number(v.section_id) || null, tell_id: Number(v.tell_id) || null, ...more });
  modal('Request form', form(fields, f ? 'Save' : 'Create form', async (v) => { await save(v); toast('Request form saved'); formDialog(p); }, { cancel: true, note: [about, link], extra: f ? [{ label: 'Replace the link', confirm: 'The old link stops working at once.', run: async () => { const r = await save(values(fields), { new_link: true }); setTimeout(() => formDialog(p)); return r; } }] : [] }));
}
async function requestGate(token) {
  const f = await api('POST', '/request', { token }).catch((e) => ({ error: e.message }));
  if (f.error) return gate('This form is not available', h('p', {}, f.error));
  const trap = field('Leave this empty', { tabindex: '-1' }), fields = { title: field('Short summary', { maxlength: 200 }), details: field('Details (optional)', { rows: 5, maxlength: 10000 }), name: field('Your name', { maxlength: 80, autocomplete: 'name' }), email: field('Your email (optional, for a reply)', { type: 'email', autocomplete: 'email' }) };
  gate(f.title, f.intro ? h('p.gnotes', {}, f.intro) : null, form(fields, 'Send request', async (v) => {
    await api('POST', '/request/send', { ...v, token, website: trap.el.value });
    gate('Request sent', h('p', {}, 'Thank you. The team can see it now.'), h('button.btn', { onclick: () => requestGate(token) }, 'Send another'));
  }), h('div.offscreen', { 'aria-hidden': 'true' }, fieldRows({ trap })));
}

// ---------- email ----------
const mailPrefs = () => dialog('Email', { now: field('Email me when something needs me: assignments, comments, mentions, messages and tasks ready to start', { type: 'checkbox', checked: !!S.me.user.mail_now }), daily: field('Email me a morning summary of overdue and upcoming tasks, when there are any', { type: 'checkbox', checked: !!S.me.user.mail_daily }) }, 'Save', (v) => api('PATCH', '/me/mail', v),
  { done: 'Saved', note: h('p', {}, S.me.mail ? `Emails go to ${S.me.user.email}. Things you already read here are not emailed.` : 'Email is not set up on this server yet, so nothing is sent for now. The site admin can set it up.') });
function mailDialog(m) {
  const fields = { host: field('Mail server', { value: m?.host || '', placeholder: 'smtp.gmail.com' }), security: choice('Security', [['starttls', 'STARTTLS, usually port 587'], ['tls', 'TLS, usually port 465'], ['none', 'None, only for a mail server without a login']], m?.security || 'starttls'), port: field('Port', { type: 'number', value: String(m?.port || 587), min: '1', max: '65535' }),
    user: field('Username', { value: m?.user || '', placeholder: 'you@gmail.com' }), password: field(m?.saved ? 'Password (leave empty to keep the saved one)' : 'Password', { type: 'password', autocomplete: 'new-password' }), from: field('Send from', { type: 'email', value: m?.from || '', placeholder: 'you@gmail.com' }), url: field('Address of TaskTracker, used for links', { value: m?.url || location.origin }) };
  fields.security.el.addEventListener('change', () => { fields.port.el.value = { starttls: 587, tls: 465, none: 25 }[fields.security.el.value]; });
  dialog('Email settings', fields, 'Save', (v) => api('PUT', '/admin/mail', { ...v, port: Number(v.port) }), { done: 'Saved. Send a test email to check it.', note: h('p', {}, 'For Gmail, use an App Password instead of your normal one. The password is stored encrypted on this server and is never shown again.') });
}
const adminExtras = ({ mail, error, timetracker }) => [
  h('section.box', {}, h('h2', {}, 'Email'), mail ? [h('p', {}, `Sends from ${mail.from} through ${mail.host}.`), error ? h('p.late', {}, `Last problem, ${ago(error.slice(0, 24))}: ${error.slice(25)} It tries again every 10 minutes.`) : null,
    h('div.actions', {}, h('button.primary', { onclick: async (e) => { e.target.disabled = true; try { toast(`Test email sent to ${(await api('POST', '/admin/mail/test')).to}`); } catch (x) { toast(x.message, true); } await refresh(); } }, 'Send a test email'), h('button.btn', { onclick: () => mailDialog(mail) }, 'Change'), h('button.btn.bad', { onclick: () => ask('Turn off email?', 'Nothing is emailed any more, and the saved password is deleted.', 'Turn off email', () => api('DELETE', '/admin/mail')) }, 'Turn off'))]
    : [h('p', {}, 'TaskTracker can email people about assignments, comments and due dates. It needs an email account to send from.'), h('button.primary', { onclick: () => mailDialog(null) }, 'Set up email')]),
  h('section.box', {}, h('h2', {}, 'TimeTracker'), h('p', {}, timetracker ? ['Linked to ', h('a', { href: timetracker, target: '_blank', rel: 'noreferrer' }, timetracker), '. Each person connects their own login on the Time page.'] : 'Link your TimeTracker app, so people can open it from here and turn their activity into logged time.'),
    h('button.btn', { onclick: () => dialog('TimeTracker address', { url: field('Address (empty for none)', { value: timetracker || '', placeholder: 'https://server/timetracker/' }) }, 'Save', (v) => api('PUT', '/admin/timetracker', v), { done: 'Saved', note: timetracker ? h('p.hint', {}, 'If you change the address, everyone has to connect again.') : null }) }, timetracker ? 'Change address' : 'Set address')),
];
