'use strict';
// Bulk changes, projects overview, time tracking, import, calendar feed, guests, request forms and email.
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { send, MailError } = require('./mailer');

module.exports = function addExtras(tools) {
  const { db, route, trash, rules, fail, text, emailOf, oneOf, minutesOf, dateOf, now, newToken, dayOf, plusDays, DAY, PRIORITIES, throttle, missed, roleIn, project, task, siteAdmin, assigneeOf, sectionOf, labelsOf,
    makeLink, post, change, place, remove, notPushed, pushDone, nextPos, fieldsOf, fieldValues, mentions, namesIn, guestsOf, canSee, readable, VISIBLE, TASK, NEED, MESSAGE } = tools;
  const meta = (key) => db.get('SELECT value FROM meta WHERE key=?', key)?.value;
  const setMeta = (key, v) => (v === null ? db.run('DELETE FROM meta WHERE key=?', key) : db.run('INSERT INTO meta VALUES(?,?) ON CONFLICT DO UPDATE SET value=excluded.value', key, v));

  // ---- many tasks at once ----
  // { ids, set, add_label, remove_label, section_id, remove } does the same to each task.
  // { items: [{ id, set, section_id }], undo: true } puts several back as they were.
  route('POST', '/api/tasks/bulk', async ({ user, body: b }) => {
    const items = Array.isArray(b.items) ? b.items : Array.isArray(b.ids) ? [...new Set(b.ids)].map((id) => ({ id, set: b.set, section_id: b.section_id })) : [];
    if (!items.length || items.length > 500 || !items.every((x) => Number.isInteger(x?.id))) fail(400, 'Choose between 1 and 500 tasks.');
    const done = [], failed = [], trashed = [], pushes = [];
    const add = b.add_label ? text(b.add_label, 'Label', 30) : null, drop = b.remove_label ? text(b.remove_label, 'Label', 30).toLowerCase() : null;
    for (const x of items) {
      let t = null;
      try {
        ({ t } = task(user, x.id));
        if (b.remove) { trashed.push(remove(user, x.id).trash); done.push({ id: x.id }); continue; }
        const set = { ...(x.set && typeof x.set === 'object' ? x.set : {}) }, out = { id: x.id, next: null, ruled: null };
        if (add || drop) set.labels = [...JSON.parse(t.labels).filter((l) => l.toLowerCase() !== drop && l.toLowerCase() !== add?.toLowerCase()), ...(add ? [add] : [])];
        const did = [];
        if (Object.keys(set).length) did.push(change(user, x.id, { ...set, undo: !!b.undo }));
        if (x.section_id) did.push(place(user, x.id, { section_id: x.section_id, before_id: x.before_id, undo: !!b.undo }));
        for (const r of did) {
          if (r.push) pushes.push(r.push);
          out.next ||= r.next;
          // What both steps' rules changed, with the values from before the first one.
          if (r.ruled) out.ruled = { ran: [...(out.ruled?.ran || []), ...r.ruled.ran], was: { ...r.ruled.was, ...out.ruled?.was }, section_id: out.ruled?.section_id || r.ruled.section_id };
        }
        done.push(out);
      } catch (e) { if (!e.status) throw e; failed.push({ id: x.id, title: t?.title || 'A task', why: e.message }); }
    }
    let warning = null;
    const work = async () => { for (let p; (p = pushes.shift());) warning = (await p()) || warning; };
    await Promise.all([1, 2, 3, 4].map(work));
    return { ok: true, done, failed, trashed, warning };
  });

  // ---- every project at a glance ----
  route('GET', '/api/overview', ({ user }) => {
    const today = dayOf(new Date());
    return db.all(`SELECT p.id,p.name,p.color,p.team_id,g.name team,
      COUNT(t.id) total,COALESCE(SUM(t.completed IS NOT NULL),0) done,COALESCE(SUM(t.completed IS NULL AND t.due<?),0) overdue,COALESCE(SUM(t.completed IS NULL AND t.assignee_id IS NULL),0) unassigned,
      COALESCE(SUM(CASE WHEN t.completed IS NOT NULL THEN 0 ELSE COALESCE((SELECT SUM(CASE WHEN s.completed IS NULL THEN s.estimate ELSE 0 END) FROM tasks s WHERE s.parent_id=t.id AND s.estimate IS NOT NULL),t.estimate,0) END),0) left_minutes,
      (SELECT COALESCE(SUM(e.minutes),0) FROM time_entries e JOIN tasks x ON x.id=e.task_id WHERE x.project_id=p.id) tracked,
      (SELECT json_object('id',x.id,'title',x.title,'due',x.due) FROM tasks x WHERE x.project_id=p.id AND x.completed IS NULL AND x.due>=? ORDER BY x.due,x.id LIMIT 1) next,
      (SELECT MAX(at) FROM (SELECT MAX(x.created) at FROM tasks x WHERE x.project_id=p.id UNION ALL SELECT MAX(x.completed) FROM tasks x WHERE x.project_id=p.id
        UNION ALL SELECT MAX(h.at) FROM history h JOIN tasks x ON x.id=h.task_id WHERE x.project_id=p.id UNION ALL SELECT MAX(c.created) FROM comments c JOIN tasks x ON x.id=c.task_id WHERE x.project_id=p.id)) active,
      (SELECT json_object('status',s.status,'week',s.week) FROM statuses s WHERE s.project_id=p.id AND s.status IS NOT NULL ORDER BY s.week DESC LIMIT 1) status
      FROM projects p JOIN teams g ON g.id=p.team_id LEFT JOIN tasks t ON t.project_id=p.id AND t.parent_id IS NULL WHERE p.archived=0 AND ${VISIBLE} GROUP BY p.id ORDER BY p.name COLLATE NOCASE`, today, today, user.is_admin, user.id)
      .map((p) => ({ ...p, next: JSON.parse(p.next), status: JSON.parse(p.status) }));
  });

  // ---- history ----
  const HISTORY = 'SELECT h.id,h.how,h.at,h.what,h.old,h.new,u.name who,t.id task_id,t.title task,t.project_id FROM history h JOIN tasks t ON t.id=h.task_id LEFT JOIN users u ON u.id=h.user_id';
  route('GET', '/api/projects/:id/history', ({ user }, id) => {
    project(user, id);
    return db.all(`SELECT * FROM (SELECT * FROM (${HISTORY} WHERE t.project_id=? ORDER BY h.id DESC LIMIT 300)
      UNION ALL SELECT * FROM (SELECT NULL,CASE WHEN t.created_by IS NOT NULL THEN NULL WHEN t.gh_number IS NULL THEN 'form' ELSE 'github' END,t.created,'added',NULL,NULL,u.name,t.id,t.title,t.project_id FROM tasks t LEFT JOIN users u ON u.id=t.created_by WHERE t.project_id=? ORDER BY t.created DESC LIMIT 300)
      UNION ALL SELECT * FROM (SELECT NULL,NULL,c.created,'commented',NULL,substr(c.body,1,200),u.name,t.id,t.title,t.project_id FROM comments c JOIN tasks t ON t.id=c.task_id LEFT JOIN users u ON u.id=c.user_id WHERE t.project_id=? ORDER BY c.id DESC LIMIT 300))
      ORDER BY at DESC,id DESC LIMIT 300`, id, id, id);
  });

  // ---- time tracking ----
  const ENTRY = 'SELECT e.id,e.task_id,e.user_id,e.day,e.minutes,e.note,u.name who FROM time_entries e JOIN users u ON u.id=e.user_id';
  const addTime = (userId, taskId, day, minutes, note = '') => db.insert('INSERT INTO time_entries(task_id,user_id,day,minutes,note,created) VALUES(?,?,?,?,?,?)', taskId, userId, day, minutes, note, now());
  // Stops the timer someone has running and logs its time, if it ran long enough to count.
  function stopTimer(userId) {
    const r = db.get('SELECT m.*,t.title FROM timers m JOIN tasks t ON t.id=m.task_id WHERE m.user_id=?', userId);
    if (!r) return null;
    const ran = Date.now() - Date.parse(r.started), minutes = Math.min(24 * 60, Math.max(1, Math.round(ran / 60000)));
    db.run('DELETE FROM timers WHERE user_id=?', userId);
    return { minutes: ran < 15000 ? 0 : minutes, title: r.title, entry: ran < 15000 ? null : addTime(userId, r.task_id, dayOf(new Date(r.started)), minutes) };
  }
  const stopTimers = (tasks, ...a) => { for (const m of db.all(`SELECT user_id FROM timers WHERE task_id IN (${tasks})`, ...a)) stopTimer(m.user_id); };
  route('POST', '/api/tasks/:id/timer', ({ user }, id) => {
    const { t } = task(user, id);
    if (t.completed) fail(400, 'This task is completed. Reopen it to track more time.');
    return db.tx(() => {
      const stopped = stopTimer(user.id);
      db.run('INSERT INTO timers VALUES(?,?,?)', user.id, id, now());
      return { ok: true, stopped };
    });
  });
  route('DELETE', '/api/timer', ({ user }) => ({ ok: true, stopped: db.tx(() => stopTimer(user.id)) }));
  const entryOf = (b, old = {}) => [dateOf('day' in b ? b.day : old.day) || fail(400, 'Choose a day.'), minutesOf('minutes' in b ? b.minutes : old.minutes, 24, 'Time'), text('note' in b ? b.note : old.note, 'Note', 500, { optional: true })];
  route('POST', '/api/tasks/:id/time', ({ user, body }, id) => { task(user, id); return { id: addTime(user.id, id, ...entryOf(body)) }; });
  const entry = (user, id) => {
    const e = db.get('SELECT * FROM time_entries WHERE id=?', id) || fail(404, 'That time entry was not found.'), { t, p } = task(user, e.task_id);
    if (e.user_id !== user.id && p.role !== 'admin') fail(403, 'You can only change your own time.');
    return { e, t, p };
  };
  route('PATCH', '/api/time/:id', ({ user, body }, id) => {
    db.run('UPDATE time_entries SET day=?,minutes=?,note=? WHERE id=?', ...entryOf(body, entry(user, id).e), id);
    return { ok: true };
  });
  route('DELETE', '/api/time/:id', ({ user }, id) => {
    const { e, t, p } = entry(user, id);
    return db.tx(() => {
      const kept = trash.keep({ kind: 'time', table: 'time_entries', id, teamId: p.team_id, name: `${Math.floor(e.minutes / 60)}h ${e.minutes % 60}m on ${e.day}`, place: t.title, by: user.id });
      db.run('DELETE FROM time_entries WHERE id=?', id);
      return { ok: true, trash: kept };
    });
  });
  // Everything logged in a period. Custom fields come from the task, or from its parent.
  route('GET', '/api/time', ({ user, query }) => {
    const from = dateOf(query.get('from')), to = dateOf(query.get('to'));
    if (!from || !to || to < from || Date.parse(to) - Date.parse(from) > 366 * DAY) fail(400, 'Choose a period of at most a year.');
    const rows = db.all(`SELECT e.id,e.task_id,e.user_id,e.day,e.minutes,e.note,u.name who,t.title task,t.estimate,COALESCE(t.parent_id,t.id) top,x.title parent,p.id project_id,p.name project,p.color project_color,p.team_id FROM time_entries e
      JOIN users u ON u.id=e.user_id JOIN tasks t ON t.id=e.task_id JOIN projects p ON p.id=t.project_id LEFT JOIN tasks x ON x.id=t.parent_id
      WHERE e.day>=? AND e.day<=? AND ${VISIBLE} AND (? IS NULL OR e.user_id=?) ORDER BY e.day DESC,e.id DESC LIMIT 20000`, from, to, user.is_admin, user.id, ...(query.get('who') === 'all' ? [null, null] : [user.id, user.id]));
    const fields = {}, of = (id) => (fields[id] ||= JSON.parse(db.get(`${TASK} WHERE t.id=?`, id).fields).map((f) => ({ name: f.name, text: f.type === 'check' ? 'Yes' : f.text })));
    return { from, to, rows: rows.map(({ top, ...r }) => ({ ...r, fields: [...of(r.task_id), ...of(top).filter((f) => !of(r.task_id).some((x) => x.name === f.name))] })) };
  });

  // ---- the TimeTracker app ----
  // It records which programs and windows someone uses. Each person connects their own login, and only they see what it returns.
  class TimeTrackerError extends Error {}
  const trackerUrl = () => meta('timetracker_url') || null;
  // A connection whose two ends have the same address stays on this machine.
  const onThisMachine = (url) => new Promise((resolve) => {
    const c = net.connect({ host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) || 443, timeout: 5000 });
    const end = (is) => { c.destroy(); resolve(is); };
    c.on('connect', () => end(c.localAddress === c.remoteAddress)); c.on('error', () => end(false)); c.on('timeout', () => end(false));
  });
  async function askTracker(login, pass, from, to) {
    const url = new URL(`api/sessions.php?from=${from}&to=${to}`, trackerUrl());
    // This server's own address may use a certificate it made itself. The request never leaves the machine then.
    const own = url.protocol === 'https:' && await onThisMachine(url);
    return new Promise((resolve, reject) => {
      const bad = (m) => reject(new TimeTrackerError(m));
      const req = (url.protocol === 'https:' ? https : http).get(url, { auth: `${login}:${pass}`, timeout: 15000, rejectUnauthorized: !own }, (res) => {
        if (res.statusCode !== 200) { res.resume(); return bad(res.statusCode === 401 ? 'TimeTracker refused that username or password.' : `TimeTracker answered with an error (${res.statusCode}).`); }
        const chunks = []; let size = 0;
        res.on('data', (c) => { size += c.length; if (size > 30e6) { bad('TimeTracker sent too much.'); req.destroy(); } else chunks.push(c); });
        res.on('error', () => bad('TimeTracker stopped answering.'));
        res.on('end', () => { try { const d = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!Array.isArray(d.sessions)) throw 0; resolve(d.sessions); } catch { bad('That address does not look like TimeTracker.'); } });
      });
      req.on('timeout', () => { bad('TimeTracker did not answer in time.'); req.destroy(); });
      req.on('error', () => bad('Could not reach TimeTracker.'));
    });
  }
  const tracked = async (fn) => { try { return await fn(); } catch (e) { if (e instanceof TimeTrackerError) fail(502, e.message); throw e; } };
  route('PUT', '/api/admin/timetracker', ({ user, body }) => {
    siteAdmin(user);
    let url = text(body.url, 'Address', 300, { optional: true });
    if (url) {
      try { url = new URL(url.endsWith('/') ? url : `${url}/`); } catch { fail(400, 'Enter the full address, starting with https://'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.search || url.hash) fail(400, 'Enter the full address, starting with https://');
      url = url.href;
    }
    if (url === (trackerUrl() || '')) return { ok: true };
    // Saved logins belong to the old address, so they must not be sent to the new one.
    db.tx(() => { setMeta('timetracker_url', url || null); db.run('DELETE FROM timetracker'); });
    return { ok: true };
  });
  route('PUT', '/api/timetracker', async ({ user, body }) => {
    if (!trackerUrl()) fail(400, 'The site admin has not set the address of TimeTracker yet.');
    const login = text(body.login, 'Username', 100), pass = typeof body.password === 'string' && body.password ? body.password.slice(0, 200) : fail(400, 'Password is required.');
    if (login.includes(':')) fail(400, 'That username is not valid.');
    const key = `timetracker:${user.id}`, at = Math.floor(Date.now() / 1000);
    throttle(key, 10);
    await tracked(async () => { try { await askTracker(login, pass, at - 60, at); } catch (e) { missed(key); throw e; } });
    db.run('INSERT INTO timetracker VALUES(?,?,?) ON CONFLICT DO UPDATE SET login=excluded.login,pass_enc=excluded.pass_enc', user.id, login, db.encrypt(pass));
    return { ok: true };
  });
  route('DELETE', '/api/timetracker', ({ user }) => { db.run('DELETE FROM timetracker WHERE user_id=?', user.id); return { ok: true }; });
  // One day of activity, with the part that mentions a project by name or repository.
  route('GET', '/api/timetracker', async ({ user, query }) => {
    const mine = db.get('SELECT * FROM timetracker WHERE user_id=?', user.id), day = dateOf(query.get('day')) || dayOf(new Date());
    if (!mine || !trackerUrl()) fail(400, 'Connect TimeTracker first.');
    const [y, m, d] = day.split('-').map(Number), from = Math.floor(new Date(y, m - 1, d) / 1000), to = Math.floor(new Date(y, m - 1, d + 1) / 1000);
    const sessions = await tracked(() => askTracker(mine.login, db.decrypt(mine.pass_enc), from, to));
    const names = db.all(`SELECT p.id,p.name,p.color,p.gh_repo FROM projects p WHERE p.archived=0 AND ${VISIBLE}`, user.is_admin, user.id)
      .flatMap((p) => [...new Set([p.name, p.gh_repo?.split('/')[1]].filter((n) => n && n.length > 3).map((n) => n.toLowerCase()))].map((name) => ({ p, name }))).sort((a, b) => b.name.length - a.name.length);
    const word = /[\p{L}\p{N}]/u, found = (title, name) => { for (let i = title.indexOf(name); i >= 0; i = title.indexOf(name, i + 1)) if (!word.test(title[i - 1] || ' ') && !word.test(title[i + name.length] || ' ')) return true; return false; };
    const apps = new Map(), projects = new Map(); let total = 0;
    for (const s of sessions) {
      const sec = Math.max(0, Math.min(Number(s.end_ts), to) - Math.max(Number(s.start_ts), from)), title = String(s.title || ''), app = String(s.domain || s.app || 'Unknown');
      if (!sec) continue;
      total += sec; apps.set(app, (apps.get(app) || 0) + sec);
      const hit = names.find((n) => found(title.toLowerCase(), n.name));
      if (!hit) continue;
      const x = projects.get(hit.p.id) || projects.set(hit.p.id, { id: hit.p.id, name: hit.p.name, color: hit.p.color, sec: 0, titles: new Map() }).get(hit.p.id);
      x.sec += sec; x.titles.set(title, (x.titles.get(title) || 0) + sec);
    }
    const top = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n), mins = (sec) => Math.round(sec / 60);
    return {
      day, minutes: mins(total), apps: top(apps, 6).map(([name, sec]) => ({ name: name.slice(0, 100), minutes: mins(sec) })),
      projects: [...projects.values()].sort((a, b) => b.sec - a.sec).map((x) => ({
        id: x.id, name: x.name, color: x.color, minutes: mins(x.sec), titles: top(x.titles, 3).map(([t]) => t.slice(0, 160)),
        logged: db.get('SELECT COALESCE(SUM(e.minutes),0) n FROM time_entries e JOIN tasks t ON t.id=e.task_id WHERE t.project_id=? AND e.user_id=? AND e.day=?', x.id, user.id, day).n,
      })).filter((x) => x.minutes),
    };
  });

  // ---- import from a spreadsheet ----
  // columns says what each column holds: a key below, 'f12' for custom field 12, 'new' for a new text field, or '' to skip it.
  const COLUMNS = ['title', 'section', 'assignee', 'email', 'start', 'due', 'priority', 'labels', 'notes', 'estimate', 'completed', 'parent'];
  route('POST', '/api/projects/:id/import', ({ user, body: b }, id) => {
    const p = project(user, id), cols = b.columns, rows = b.rows;
    if (!Array.isArray(cols) || cols.length > 100 || !Array.isArray(rows) || !rows.length || rows.length > 2000 || !rows.every((r) => Array.isArray(r) && r.every((c) => typeof c === 'string'))) fail(400, 'Import between 1 and 2,000 rows at a time.');
    const known = fieldsOf(id), used = cols.filter((c) => c && c !== 'new');
    if (!used.includes('title')) fail(400, 'Choose which column holds the task name.');
    if (new Set(used).size < used.length) fail(400, 'Two columns are set to the same thing.');
    for (const c of used) if (!COLUMNS.includes(c) && !known.some((f) => `f${f.id}` === c)) fail(400, 'One of the columns is not valid.');
    const people = db.all('SELECT u.id,u.name,u.email FROM team_members m JOIN users u ON u.id=m.user_id WHERE m.team_id=?', p.team_id), low = (s) => s.trim().toLowerCase();
    const skipped = {}, skip = (what) => { skipped[what] = (skipped[what] || 0) + 1; return null; };
    const day = (v) => {
      if (!v) return null;
      let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ].*)?$/.exec(v), y, mo, d;
      if (m) [, y, mo, d] = m;
      else if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?:[T ].*)?$/.exec(v))) { y = m[3]; [mo, d] = b.day_first ? [m[2], m[1]] : [m[1], m[2]]; } else return skip('dates');
      const out = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`, at = new Date(`${out}T00:00Z`);
      return Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== out ? skip('dates') : out;
    };
    const length = (v) => {
      const s = low(v).replace(',', '.'); if (!s) return null;
      const m = /^(?:(\d*\.?\d+)\s*(?:h(?:(?:ou)?rs?)?)?)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?$/.exec(s), n = m && Math.round(Number(m[1] || 0) * 60) + Number(m[2] || 0);
      return n > 0 && n <= 60000 ? n : skip('estimates');
    };
    return db.tx(() => {
      const fresh = cols.map((c, i) => (c === 'new' ? i : -1)).filter((i) => i >= 0);
      if (known.length + fresh.length > 20) fail(400, 'A project can have up to 20 custom fields.');
      const target = new Map(cols.map((c, i) => [i, /^f\d+$/.test(c) ? known.find((f) => `f${f.id}` === c) : null]));
      for (const i of fresh) {
        const base = text(b.names?.[i], 'Column name', 1000).slice(0, 55); let name = base;
        for (let n = 2; known.some((f) => low(f.name) === low(name)); n++) name = `${base} ${n}`;
        const f = { id: db.insert("INSERT INTO fields(project_id,name,type,shown,pos) VALUES(?,?,'text',0,?)", id, name, known.length + 1), name, type: 'text', options: [] };
        known.push(f); target.set(i, f);
      }
      const sections = new Map(db.all('SELECT id,name FROM sections WHERE project_id=? ORDER BY pos,id', id).reverse().map((s) => [low(s.name), s.id])), [first] = [...sections.values()].slice(-1);
      const sectionId = (v) => {
        if (!v) return first;
        if (!sections.has(low(v))) {
          if (sections.size >= 100) return first;
          sections.set(low(v), db.insert('INSERT INTO sections(project_id,name,pos) SELECT ?,?,COALESCE(MAX(pos),0)+1 FROM sections WHERE project_id=?', id, v.slice(0, 80), id));
        }
        return sections.get(low(v));
      };
      const byName = new Map(), ids = []; let pos = nextPos(id);
      // Parents first, so a subtask can come before its parent in the file.
      const list = rows.map((r) => Object.fromEntries(cols.map((c, i) => [c === 'new' ? `new${i}` : c, (r[i] || '').trim()]).concat([['row', r]])));
      for (const child of [false, true]) for (const v of list) {
        if (!!v.parent !== child) continue;
        if (!v.title) { skip('rows without a name'); continue; }
        let parent = child ? byName.get(low(v.parent)) || null : null;
        if (child && !parent) skip('subtasks whose parent was not found, added as tasks');
        const who = people.find((x) => v.email && low(x.email) === low(v.email)) || people.find((x) => v.assignee && [low(x.name), low(x.email)].includes(low(v.assignee)));
        if (!who && (v.email || v.assignee)) skip('assignees who are not in the team');
        let start = day(v.start), due = day(v.due); if (start && due && start > due) start = null;
        const pri = v.priority ? PRIORITIES.find((x) => low(v.priority).startsWith(x)) || (/^(urgent|critical|highest)/i.test(v.priority) ? 'high' : skip('priorities')) : null;
        const yes = v.completed && !/^(no|n|false|0|open|incomplete|not.*|to ?do)$/i.test(v.completed), on = yes && /\d{4}/.test(v.completed) ? day(v.completed) : null;
        const labels = [...new Map((v.labels || '').split(/[,;]/).map((l) => l.trim().slice(0, 30)).filter(Boolean).map((l) => [low(l), l])).values()].slice(0, 10);
        const tid = db.insert('INSERT INTO tasks(project_id,section_id,parent_id,title,notes,assignee_id,priority,labels,estimate,start,due,completed,pos,created_by,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          id, parent ? null : sectionId(v.section), parent, v.title.replace(/\s+/g, ' ').slice(0, 500), (v.notes || '').slice(0, 60000), who?.id || null, pri, labelsOf(p.team_id, labels), length(v.estimate || ''), start, due, yes ? (on ? `${on}T12:00:00.000Z` : now()) : null, pos++, user.id, now());
        for (const [i, f] of target) {
          const raw = f && (v.row[i] || '').trim();
          if (!raw) continue;
          const value = f.type === 'choice' ? f.options.find((o) => low(o.name) === low(raw))?.id : f.type === 'date' ? day(raw) : f.type === 'number' ? (Number.isFinite(Number(raw.replace(/[,$€£\s]/g, ''))) ? raw.replace(/[,$€£\s]/g, '') : null) : f.type === 'check' ? (/^(yes|y|true|1|x)$/i.test(raw) ? '1' : 0) : raw.slice(0, 500);
          if (value) db.as({ quiet: true }, () => { for (const [fid, val] of fieldValues(p, { [f.id]: value })) db.run('INSERT INTO field_values VALUES(?,?,?)', tid, fid, val); }); else if (value !== 0) skip(`values for ${f.name}`);
        }
        // Deeper levels are added under the same top task.
        if (!byName.has(low(v.title))) byName.set(low(v.title), parent || tid);
        ids.push(tid);
      }
      if (!ids.length) fail(400, 'None of the rows has a task name.');
      return { ids, skipped };
    });
  });

  // ---- calendar feed ----
  route('POST', '/api/me/feed', ({ user, body }) => {
    const token = body.off ? null : newToken();
    db.run('UPDATE users SET feed=? WHERE id=?', token, user.id);
    return { feed: token };
  });
  function calendar(token, all, base, ip) {
    throttle(`feed:${ip}`, 30);
    const u = db.get('SELECT * FROM users WHERE feed=? AND disabled=0', token);
    if (!u) { missed(`feed:${ip}`); return null; }
    const rows = db.all(`SELECT t.id,t.title,t.due,t.created,p.id project_id,p.name project,a.name who FROM tasks t JOIN projects p ON p.id=t.project_id LEFT JOIN users a ON a.id=t.assignee_id
      WHERE t.completed IS NULL AND t.due IS NOT NULL AND p.archived=0 AND ${VISIBLE} AND (? OR t.assignee_id=?) ORDER BY t.due LIMIT 5000`, u.is_admin, u.id, all ? 1 : 0, u.id);
    const esc = (s) => s.replace(/[\;,]/g, '\\$&').replace(/\r?\n/g, '\\n').replace(/[\0-\x1f]/g, '');
    // Lines may be at most 75 bytes long.
    const fold = (l) => { const out = []; let line = ''; for (const c of l) { if (Buffer.byteLength(line + c) > 73) { out.push(line); line = ''; } line += c; } return [...out, line].join('\r\n '); };
    const flat = (d) => d.replace(/-/g, ''), stamp = now().replace(/[-:]|\.\d+/g, '');
    return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//TaskTracker//EN', 'CALSCALE:GREGORIAN', `X-WR-CALNAME:TaskTracker${all ? ' (all tasks)' : ''}`, 'X-PUBLISHED-TTL:PT1H',
      ...rows.flatMap((t) => ['BEGIN:VEVENT', `UID:task-${t.id}@tasktracker`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${flat(t.due)}`, `DTEND;VALUE=DATE:${flat(plusDays(t.due, 1))}`, `SUMMARY:${esc(t.title)}`,
        `DESCRIPTION:${esc(`${t.project}${all && t.who ? `, ${t.who}` : ''}\n${base}/#/p/${t.project_id}/list/${t.id}`)}`, 'TRANSP:TRANSPARENT', 'END:VEVENT']), 'END:VCALENDAR', ''].map(fold).join('\r\n');
  }

  // ---- guests ----
  route('GET', '/api/projects/:id/guests', ({ user }, id) => {
    project(user, id, true);
    return { guests: guestsOf(id), invites: db.all("SELECT id,email,role can,expires FROM links WHERE kind='invite' AND project_id=? AND expires>? ORDER BY id DESC", id, Date.now()) };
  });
  const CAN = ['view', 'comment'];
  route('POST', '/api/projects/:id/guests', ({ user, body }, id) => {
    const p = project(user, id, true), email = emailOf(body.email), can = oneOf(body.can, CAN, 'Access');
    if (db.get('SELECT 1 FROM team_members m JOIN users u ON u.id=m.user_id WHERE m.team_id=? AND u.email=?', p.team_id, email)) fail(400, 'That person is in this team, so they can already see this project.');
    db.run("DELETE FROM links WHERE kind='invite' AND project_id=? AND email=?", id, email);
    return makeLink('invite', user.id, 7, { teamId: p.team_id, email, role: can, projectId: id });
  });
  route('PATCH', '/api/projects/:id/guests/:id', ({ user, body }, id, uid) => {
    project(user, id, true);
    if (!db.run('UPDATE project_guests SET can=? WHERE project_id=? AND user_id=?', oneOf(body.can, CAN, 'Access'), id, uid).changes) fail(404, 'That guest was not found.');
    return { ok: true };
  });
  // A guest can also leave by themselves.
  route('DELETE', '/api/projects/:id/guests/:id', ({ user }, id, uid) => {
    if (uid !== user.id) project(user, id, true);
    if (!db.run('DELETE FROM project_guests WHERE project_id=? AND user_id=?', id, uid).changes) fail(404, 'That guest was not found.');
    return { ok: true };
  });
  // Only these parts of a task leave the team. Estimates, time, custom fields, GitHub and history stay inside.
  const OPEN = ['id', 'project_id', 'section_id', 'parent_id', 'title', 'notes', 'assignee', 'start', 'due', 'priority', 'completed', 'labels', 'section', 'parent', 'comments', 'files', 'subtasks', 'subtasks_done', 'created'];
  const plain = (t) => Object.fromEntries(OPEN.map((k) => [k, t[k]]));
  const forGuest = {
    project: (p) => ({
      project: p, sections: db.all('SELECT id,name FROM sections WHERE project_id=? ORDER BY pos,id', p.id),
      tasks: db.all(`${TASK} WHERE t.project_id=? AND t.parent_id IS NULL ORDER BY t.pos,t.id`, p.id).map(plain), subtasks: db.all(`${TASK} WHERE t.project_id=? AND t.parent_id IS NOT NULL ORDER BY t.pos,t.id`, p.id).map(plain),
    }),
    task: (p, t) => ({
      project: p, task: plain(db.get(`${TASK} WHERE t.id=?`, t.id)), parent: t.parent_id ? db.get('SELECT id,title FROM tasks WHERE id=?', t.parent_id) : null, subtasks: db.all(`${TASK} WHERE t.parent_id=? ORDER BY t.pos,t.id`, t.id).map(plain),
      files: db.all('SELECT f.id,f.name,f.size,f.created,u.name author FROM files f LEFT JOIN users u ON u.id=f.user_id WHERE task_id=? ORDER BY f.id', t.id),
      comments: db.all('SELECT c.id,c.user_id,c.body,c.created,u.name author FROM comments c LEFT JOIN users u ON u.id=c.user_id WHERE task_id=? ORDER BY c.id', t.id).map((c) => ({ ...c, at: mentions(c.body, namesIn(p)).map((m) => m.text) })),
    }),
  };

  // ---- request forms ----
  const formRow = (id) => db.get('SELECT token,active,title,intro,section_id,label,tell_id FROM forms WHERE project_id=?', id) || null;
  route('GET', '/api/projects/:id/form', ({ user }, id) => { project(user, id); return { form: formRow(id) }; });
  route('PUT', '/api/projects/:id/form', ({ user, body: b }, id) => {
    const p = project(user, id, true), old = formRow(id);
    db.run(`INSERT INTO forms VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET token=excluded.token,active=excluded.active,title=excluded.title,intro=excluded.intro,section_id=excluded.section_id,label=excluded.label,tell_id=excluded.tell_id`,
      id, old && !b.new_link ? old.token : newToken().slice(0, 24), b.active ? 1 : 0, text(b.title, 'Title', 120), text(b.intro, 'Introduction', 2000, { optional: true }), b.section_id ? sectionOf(id, b.section_id) : null, text(b.label, 'Label', 30, { optional: true }) || null, assigneeOf(p.team_id, b.tell_id ?? null));
    return { form: formRow(id) };
  });
  const formAt = (ip, token) => {
    throttle(`form:${ip}`, 40);
    const f = db.get('SELECT f.*,p.team_id FROM forms f JOIN projects p ON p.id=f.project_id WHERE f.token=? AND f.active=1 AND p.archived=0', text(token, 'Link', 60));
    if (!f) { missed(`form:${ip}`); fail(404, 'This form is not available any more.'); }
    return f;
  };
  route('POST', '/api/request', ({ ip, body }) => { const { title, intro } = formAt(ip, body.token); return { title, intro }; }, true);
  route('POST', '/api/request/send', ({ ip, body: b }) => {
    const f = formAt(ip, b.token);
    if (b.website) return { ok: true }; // a box people cannot see, filled in by a program
    throttle(`sent:${ip}`, 10); throttle(`sent:form${f.project_id}`, 60);
    const title = text(b.title, 'Short summary', 200).replace(/\s+/g, ' '), details = text(b.details, 'Details', 10000, { optional: true }), name = text(b.name, 'Your name', 80).replace(/\s+/g, ' '), email = b.email ? emailOf(b.email) : null;
    missed(`sent:${ip}`, `sent:form${f.project_id}`);
    const id = db.tx(() => {
      const tid = db.insert('INSERT INTO tasks(project_id,section_id,title,notes,labels,pos,created) VALUES(?,COALESCE(?,(SELECT id FROM sections WHERE project_id=? ORDER BY pos,id LIMIT 1)),?,?,?,?,?)',
        f.project_id, f.section_id, f.project_id, title, `${details ? `${details}\n\n` : ''}Requested by ${name}${email ? ` (${email})` : ''} on the request form`, f.label ? labelsOf(f.team_id, [f.label]) : '[]', nextPos(f.project_id), now());
      if (f.tell_id && canSee(f.tell_id, f.team_id)) post('request', null, f.tell_id, name, tid);
      return rules.run(tid, null, null)?.completed ? tid : null;
    });
    if (id) pushDone(id).catch(() => {});
    return { ok: true };
  }, true);

  // ---- email ----
  const mailSet = () => { const m = JSON.parse(meta('mail') || 'null'); return m && { ...m, pass: m.pass_enc ? db.decrypt(m.pass_enc) : '' }; };
  route('GET', '/api/admin/mail', ({ user }) => {
    siteAdmin(user);
    const m = JSON.parse(meta('mail') || 'null');
    return { mail: m && { host: m.host, port: m.port, security: m.security, user: m.user, from: m.from, url: m.url, saved: !!m.pass_enc }, error: meta('mail_error') || null, timetracker: trackerUrl() };
  });
  route('PUT', '/api/admin/mail', ({ user, body: b }) => {
    siteAdmin(user);
    const old = JSON.parse(meta('mail') || 'null'), host = text(b.host, 'Mail server', 200).toLowerCase(), port = Number(b.port), login = text(b.user, 'Username', 200, { optional: true });
    if (!/^[\w.:-]+$/.test(host)) fail(400, 'Mail server must be a name such as smtp.gmail.com.');
    if (!Number.isInteger(port) || port < 1 || port > 65535) fail(400, 'Port is not valid.');
    const security = oneOf(b.security, ['tls', 'starttls', 'none'], 'Security');
    if (login && security === 'none') fail(400, 'A password is never sent without encryption. Choose a secure connection, or leave the username empty.');
    // The saved password is only reused for the server and account it was typed for.
    const same = old && old.host === host && old.user === login, pass = typeof b.password === 'string' && b.password ? db.encrypt(b.password.slice(0, 500)) : same ? old.pass_enc : null;
    if (login && !pass) fail(400, 'Type the password for this account.');
    let url; try { url = new URL(b.url).origin; } catch { fail(400, 'Enter the address people use for TaskTracker, starting with https://'); }
    if (!/^https?:/.test(url)) fail(400, 'Enter the address people use for TaskTracker, starting with https://');
    db.tx(() => {
      // Notices from before email was on are not sent.
      if (!old) db.run("UPDATE messages SET mailed='before' WHERE mailed IS NULL");
      setMeta('mail', JSON.stringify({ host, port, security, user: login, from: emailOf(b.from), url, pass_enc: login ? pass : null })); setMeta('mail_error', null);
    });
    return { ok: true };
  });
  route('DELETE', '/api/admin/mail', ({ user }) => { siteAdmin(user); setMeta('mail', null); setMeta('mail_error', null); return { ok: true }; });
  route('POST', '/api/admin/mail/test', async ({ user }) => {
    siteAdmin(user);
    const m = mailSet() || fail(400, 'Save the email settings first.');
    try { await send(m, { to: user.email, subject: 'TaskTracker test email', text: `This is a test from TaskTracker. Email is working.\n\n${m.url}\n` }); setMeta('mail_error', null); } catch (e) { if (e instanceof MailError) fail(502, e.message); throw e; }
    return { ok: true, to: user.email };
  });
  route('PATCH', '/api/me/mail', ({ user, body: b }) => {
    db.run('UPDATE users SET mail_now=?,mail_daily=? WHERE id=?', b.now ? 1 : 0, b.daily ? 1 : 0, user.id);
    return { ok: true };
  });
  const says = (m, url) => {
    const at = m.task_id ? `${url}/#/p/${m.project_id}/list/${m.task_id}` : `${url}/#/inbox`, quote = m.body ? `\n\n${m.body.slice(0, 2000)}` : '', who = m.sender || 'Someone', name = m.task || 'a task';
    const [line, more = ''] = {
      assigned: [`${who} assigned you “${m.task || m.body}”`], comment: [`${who} commented on “${name}”`, quote], mention: [`${who} mentioned you in “${name}”`, quote], message: [`Message from ${who}${m.task ? ` about “${m.task}”` : ''}`, quote],
      ready: [`“${name}” is ready to start`, '\n\nNothing is holding it up any more.'], rule: [`A rule ran for “${name}”`, quote], request: [`New request from ${m.body}: “${name}”`], report: ['Last week’s status report is ready'], backup: ['The off-server backup has stopped', `\n\nThe last copy was made on ${m.body.slice(0, 10)}.`],
    }[m.kind] || [];
    return line && { line, text: `${line}${more}\n${m.kind === 'report' ? `${url}/#/report/all/${m.body}` : m.kind === 'backup' ? `${url}/#/admin` : at}` };
  };
  let sending = false, retry = 0;
  // Runs every minute. Notices wait two minutes first, and are left out if they were read in the app by then.
  async function sendMail(at = new Date(), wait = 120000) {
    const m = mailSet();
    if (!m || sending || Date.now() < retry) return 0;
    sending = true;
    const foot = `\n\n--\nYou can change which emails you get in TaskTracker: click your initials, then Email.\n${m.url}\n`; let n = 0;
    try {
      db.run("UPDATE messages SET mailed='skipped' WHERE mailed IS NULL AND (read IS NOT NULL OR to_hidden=1 OR kind IN ('due','overdue') OR created<? OR to_id IN (SELECT id FROM users WHERE disabled=1 OR mail_now=0))", new Date(Date.now() - 2 * DAY).toISOString());
      for (const { to_id: uid } of db.all('SELECT DISTINCT to_id FROM messages WHERE mailed IS NULL AND created<=?', new Date(Date.now() - wait).toISOString())) {
        const u = db.get('SELECT * FROM users WHERE id=?', uid), rows = readable(u, db.all(`${MESSAGE} WHERE m.to_id=? AND m.mailed IS NULL ORDER BY m.id LIMIT 50`, uid)), parts = rows.map((r) => says(r, m.url)).filter(Boolean);
        if (parts.length) { await send(m, { to: u.email, subject: parts.length === 1 ? parts[0].line : `${parts.length} new things in TaskTracker`, text: parts.map((p) => p.text).join('\n\n') + foot }); n++; }
        for (const r of rows) db.run('UPDATE messages SET mailed=? WHERE id=?', now(), r.id);
      }
      const today = dayOf(at), week = plusDays(today, 7);
      if (at.getHours() >= 7) for (const u of db.all('SELECT * FROM users WHERE disabled=0 AND mail_daily=1 AND mail_day IS NOT ?', today)) {
        const rows = db.all(`SELECT t.id,t.title,t.due,p.id project_id,p.name project FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.assignee_id=? AND t.completed IS NULL AND p.archived=0 AND t.due<=? AND ${VISIBLE} ORDER BY t.due,t.id`, u.id, week, u.is_admin, u.id);
        const part = (name, list) => (list.length ? `${name}\n${list.slice(0, 50).map((t) => `- ${t.title} (${t.project}${t.due === today ? '' : `, ${t.due}`})\n  ${m.url}/#/p/${t.project_id}/list/${t.id}`).join('\n')}${list.length > 50 ? `\n- and ${list.length - 50} more` : ''}` : null);
        const late = rows.filter((t) => t.due < today), due = rows.filter((t) => t.due === today), body = [part('OVERDUE', late), part('DUE TODAY', due), part('NEXT 7 DAYS', rows.filter((t) => t.due > today))].filter(Boolean);
        if (body.length) { await send(m, { to: u.email, subject: `Your day: ${due.length} due today${late.length ? `, ${late.length} overdue` : ''}`, text: body.join('\n\n') + foot }); n++; }
        db.run('UPDATE users SET mail_day=? WHERE id=?', today, u.id);
      }
      setMeta('mail_error', null);
    } catch (e) {
      if (!(e instanceof MailError)) throw e;
      setMeta('mail_error', `${now()} ${e.message}`); retry = Date.now() + 600000;
    } finally { sending = false; }
    return n;
  }

  return {
    forGuest, stopTimers, calendar, sendMail,
    taskParts: (id) => ({
      history: db.all(`${HISTORY} WHERE h.task_id=? ORDER BY h.id DESC LIMIT 100`, id),
      time: db.all(`${ENTRY} WHERE e.task_id=? ORDER BY e.day DESC,e.id DESC LIMIT 200`, id),
      timing: db.all('SELECT u.id,u.name FROM timers m JOIN users u ON u.id=m.user_id WHERE m.task_id=?', id),
    }),
    me: (user) => ({
      guest: db.all('SELECT p.id,p.name,p.color,g.can FROM project_guests g JOIN projects p ON p.id=g.project_id WHERE g.user_id=? AND p.archived=0 ORDER BY p.name COLLATE NOCASE', user.id).filter((p) => !roleIn(user, db.get('SELECT team_id FROM projects WHERE id=?', p.id).team_id)),
      timer: db.get('SELECT m.started,t.id,t.title,t.project_id,p.team_id FROM timers m JOIN tasks t ON t.id=m.task_id JOIN projects p ON p.id=t.project_id WHERE m.user_id=?', user.id) || null,
      timetracker: { url: trackerUrl(), login: db.get('SELECT login FROM timetracker WHERE user_id=?', user.id)?.login || null },
      mail: !!meta('mail'), feed: db.get('SELECT feed FROM users WHERE id=?', user.id).feed,
    }),
  };
};
