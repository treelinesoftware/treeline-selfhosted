'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { open } = require('./db');
const addExtras = require('./extras');
const TEMPLATES = require('./templates');
const { create: createRules } = require('./rules');
const { create: createTrash, TrashError, DAYS: TRASH_DAYS } = require('./trash');
const { create: createGitHub, GitHubError } = require('./github');

const scrypt = promisify(crypto.scrypt);
const DAY = 86400000;
const SESSION_DAYS = 30;
const COLORS = ['green', 'blue', 'amber', 'red', 'purple', 'teal', 'pink', 'slate'];
const MB = 1024 * 1024;
const MAX_FILE = 25 * MB;
const IMAGES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const SENT = Symbol('response already sent');
const PRIORITIES = ['high', 'medium', 'low'];

const REPEATS = ['daily', 'weekdays', 'weekly', 'biweekly', 'monthly', 'quarterly', 'yearly'];
const REMIND_HOUR = 7;

// A day in the server's own time zone.
const dayOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
// The next time a repeating task is due: the first date in its pattern after `due` that is not already past.
// `day` keeps a task due on the 31st from sliding to the 28th for good after February.
function nextDue(due, repeat, day, today) {
  const [y, m, d] = due.split('-').map(Number);
  const months = { monthly: 1, quarterly: 3, yearly: 12 }[repeat], days = { daily: 1, weekdays: 1, weekly: 7, biweekly: 14 }[repeat];
  for (let k = 1; ; k++) {
    const last = new Date(Date.UTC(y, m + k * months, 0)).getUTCDate();
    const at = months ? new Date(Date.UTC(y, m - 1 + k * months, Math.min(day || d, last))) : new Date(Date.UTC(y, m - 1, d + k * days));
    if (at.getUTCFullYear() > 9999) return null;
    if (repeat === 'weekdays' && [0, 6].includes(at.getUTCDay())) continue;
    const next = at.toISOString().slice(0, 10);
    if (next >= today) return next;
  }
}
const plusDays = (date, n) => (date ? new Date(Date.parse(date) + n * DAY).toISOString().slice(0, 10) : null);

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };
const now = () => new Date().toISOString();
const newToken = () => crypto.randomBytes(32).toString('base64url');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(pw, salt, 64)).toString('hex')}`;
}
async function checkPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  return crypto.timingSafeEqual(await scrypt(pw, Buffer.from(salt, 'hex'), 64), Buffer.from(hash, 'hex'));
}

// ---- input checks ----
function text(v, label, max, { optional = false } = {}) {
  if (v === undefined || v === null) v = '';
  if (typeof v !== 'string') fail(400, `${label} must be text.`);
  v = v.trim();
  if (!v && !optional) fail(400, `${label} is required.`);
  if (v.length > max) fail(400, `${label} is too long (${max} characters at most).`);
  return v;
}
function emailOf(v) {
  const e = text(v, 'Email', 200).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) fail(400, 'Enter a valid email address.');
  return e;
}
function passwordOf(v) {
  if (typeof v !== 'string' || v.length < 10) fail(400, 'Use a password of at least 10 characters.');
  if (v.length > 200) fail(400, 'That password is too long.');
  return v;
}
function oneOf(v, list, label) {
  if (!list.includes(v)) fail(400, `${label} is not valid.`);
  return v;
}
function minutesOf(v, maxHours, label) {
  if (!Number.isInteger(v) || v < 1 || v > maxHours * 60) fail(400, `${label} must be between 1 minute and ${maxHours} hours.`);
  return v;
}
function dateOf(v) {
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(v) || Number.isNaN(Date.parse(v))) fail(400, 'Due date is not valid.');
  return v;
}

function createApp({ dataDir, githubApi, trustedProxies = [], maxStorage = 5 * 1024 * MB }) {
  const db = open(dataDir);
  const gh = createGitHub({ db, api: githubApi, onCompletion: (id, done) => { if (done) { startNext(id); release(id); } else undoNext(id); },
    before: (id) => rules.snapshot(id), after: (id, was) => { if (rules.run(id, was)?.completed) owed.add(id); },
    onSynced: async () => { for (const id of [...owed]) { owed.delete(id); const why = await pushDone(id); if (why) console.error(`close issue for task ${id}: ${why}`); } } });
  // What a sync changes is put down to GitHub, also when a person started it.
  for (const k of ['sync', 'syncAll']) { const run = gh[k]; gh[k] = (...a) => db.as({ how: 'github' }, () => run(...a)); }
  const owed = new Set(); // tasks a rule completed during a sync, whose issues still have to be closed
  const trash = createTrash(db);
  const filesDir = path.join(dataDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
  // Deleting a task or project removes its file records; this removes the files themselves.
  function sweepFiles() {
    const known = new Set(db.all('SELECT disk FROM files UNION ALL SELECT disk FROM trash_files').map((f) => f.disk));
    for (const f of fs.readdirSync(filesDir)) {
      const full = path.join(filesDir, f);
      const uploading = f.endsWith('.tmp') && fs.statSync(full).mtimeMs > Date.now() - 3600000;
      if (!known.has(f) && !uploading) fs.rmSync(full, { force: true });
    }
  }
  const setupFile = path.join(dataDir, 'setup-code');
  const needsSetup = () => !db.get('SELECT 1 FROM users LIMIT 1');
  if (needsSetup() && !fs.existsSync(setupFile)) fs.writeFileSync(setupFile, newToken(), { mode: 0o600 });

  // ---- sign-in throttling ----
  const attempts = new Map();
  function throttle(key, max) {
    const a = attempts.get(key);
    if (a && a.until > Date.now() && a.n >= max) fail(429, 'Too many attempts. Wait 15 minutes and try again.');
  }
  function missed(...keys) {
    for (const key of keys) {
      const a = attempts.get(key);
      if (a && a.until > Date.now()) a.n++;
      else attempts.set(key, { n: 1, until: Date.now() + 15 * 60000 });
    }
  }

  // ---- access ----
  function roleIn(user, teamId) {
    if (user.is_admin) return db.get('SELECT 1 FROM teams WHERE id=?', teamId) ? 'admin' : null;
    return db.get('SELECT role FROM team_members WHERE team_id=? AND user_id=?', teamId, user.id)?.role || null;
  }
  function team(user, id, admin = false) {
    const role = roleIn(user, id);
    if (!role) fail(404, 'Team not found.');
    if (admin && role !== 'admin') fail(403, 'Only a team admin can do this.');
    return { ...db.get('SELECT * FROM teams WHERE id=?', id), role };
  }
  function project(user, id, admin = false) {
    const p = db.get('SELECT * FROM projects WHERE id=?', id);
    const role = p && roleIn(user, p.team_id);
    if (!role) fail(404, 'Project not found.');
    if (admin && role !== 'admin') fail(403, 'Only a team admin can do this.');
    return { ...p, role };
  }
  function task(user, id) {
    const t = db.get('SELECT * FROM tasks WHERE id=?', id);
    if (!t) fail(404, 'Task not found.');
    return { t, p: project(user, t.project_id) };
  }
  // For the few things a guest of the project may do as well. can is 'view', 'comment' or 'all'.
  function view(user, id) {
    const p = db.get('SELECT * FROM projects WHERE id=?', id), role = p && roleIn(user, p.team_id);
    if (role) return { ...p, role, can: 'all' };
    const can = p && db.get('SELECT can FROM project_guests WHERE project_id=? AND user_id=?', id, user.id)?.can;
    if (!can) fail(404, 'Project not found.');
    return { id: p.id, team_id: p.team_id, name: p.name, color: p.color, description: p.description, archived: p.archived, created: p.created, role: 'guest', can };
  }
  function viewTask(user, id) {
    const t = db.get('SELECT * FROM tasks WHERE id=?', id);
    if (!t) fail(404, 'Task not found.');
    return { t, p: view(user, t.project_id) };
  }
  function siteAdmin(user) { if (!user.is_admin) fail(403, 'Only the site admin can do this.'); }
  function assigneeOf(teamId, id) {
    if (id === null || id === '') return null;
    if (!Number.isInteger(id) || !db.get('SELECT 1 FROM team_members WHERE team_id=? AND user_id=?', teamId, id)) fail(400, 'The assignee must be a member of this team.');
    return id;
  }
  function sectionOf(projectId, id) {
    if (!Number.isInteger(id) || !db.get('SELECT 1 FROM sections WHERE id=? AND project_id=?', id, projectId)) fail(400, 'That section is not in this project.');
    return id;
  }
  function keepOneAdmin(teamId, userId) {
    const m = db.get('SELECT role FROM team_members WHERE team_id=? AND user_id=?', teamId, userId);
    if (!m) fail(404, 'That person is not in this team.');
    if (m.role === 'admin' && db.get("SELECT COUNT(*) n FROM team_members WHERE team_id=? AND role='admin'", teamId).n < 2) fail(400, 'A team needs at least one admin. Make someone else an admin first.');
  }

  // ---- sessions and links ----
  function startSession(ctx, userId) {
    const token = newToken();
    db.run('DELETE FROM sessions WHERE expires<?', Date.now());
    db.run('INSERT INTO sessions VALUES(?,?,?)', sha(token), userId, Date.now() + SESSION_DAYS * DAY);
    setCookie(ctx, token, SESSION_DAYS * 86400);
  }
  function setCookie(ctx, value, age) {
    ctx.res.setHeader('Set-Cookie', `tt_session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${ctx.https ? '; Secure' : ''}`);
  }
  function makeLink(kind, by, days, { teamId = null, email = null, role = null, userId = null, projectId = null }) {
    const token = newToken();
    db.run('DELETE FROM links WHERE expires<?', Date.now());
    db.run('INSERT INTO links(hash,kind,team_id,email,role,user_id,project_id,created_by,created,expires) VALUES(?,?,?,?,?,?,?,?,?,?)',
      sha(token), kind, teamId, email, role, userId, projectId, by, now(), Date.now() + days * DAY);
    return { path: `/#/${kind}/${token}`, days };
  }
  function link(token) {
    const l = db.get('SELECT * FROM links WHERE hash=? AND expires>?', sha(token || ''), Date.now());
    if (!l) fail(404, 'This link has expired or was already used. Ask for a new one.');
    return l;
  }
  const join = (l, userId) => (l.project_id ? roleIn(db.get('SELECT * FROM users WHERE id=?', userId), l.team_id) || db.run('INSERT INTO project_guests VALUES(?,?,?) ON CONFLICT DO UPDATE SET can=excluded.can', l.project_id, userId, l.role)
    : db.run('INSERT INTO team_members VALUES(?,?,?) ON CONFLICT DO UPDATE SET role=excluded.role', l.team_id, userId, l.role));

  // Imported repositories start with two-way sync on.
  function createProject(teamId, name, color, description = '', repo = null, sections = ['To do', 'In progress', 'Done']) {
    const id = db.insert('INSERT INTO projects(team_id,name,color,description,gh_repo,gh_push,created) VALUES(?,?,?,?,?,?,?)', teamId, name, color, description, repo, repo ? 1 : 0, now());
    sections.forEach((s, i) => db.run('INSERT INTO sections(project_id,name,pos) VALUES(?,?,?)', id, s, i));
    return id;
  }
  // ---- templates ----
  // Fills a new project from a template. Without a start date, tasks get no dates and so cannot repeat.
  function fromTemplate(user, teamId, name, color, data, start) {
    const id = createProject(teamId, name, color, data.description || '', null, data.sections);
    if (data.ideas) db.run('UPDATE projects SET ideas=1 WHERE id=?', id);
    const fields = (data.fields || []).map((f, i) => db.insert('INSERT INTO fields(project_id,name,type,options,shown,pos) VALUES(?,?,?,?,?,?)', id, f.name, f.type, JSON.stringify(f.options), f.shown, i));
    const sections = db.all('SELECT id FROM sections WHERE project_id=? ORDER BY pos,id', id).map((s) => s.id), made = [];
    let pos = 1;
    const add = (t, section, parent) => {
      const on = (n) => (start && Number.isInteger(n) ? plusDays(start, n) : null), due = on(t.due);
      const tid = db.insert('INSERT INTO tasks(project_id,section_id,parent_id,title,notes,priority,labels,estimate,start,due,repeat,repeat_day,pos,created_by,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        id, section, parent, t.title, t.notes || '', t.priority || null, JSON.stringify(t.labels || []), t.estimate || null, on(t.start), due, (due && !parent && t.repeat) || null, dayNumber(due), pos++, user.id, now());
      for (const [i, v] of t.fields || []) if (fields[i]) db.run('INSERT INTO field_values VALUES(?,?,?)', tid, fields[i], v);
      made.push([tid, t.needs || []]);
      return tid;
    };
    for (const t of data.tasks) { const tid = add(t, sections[t.section] || sections[0], null); for (const s of t.subtasks || []) add(s, null, tid); }
    // needs holds places in the list of all tasks, each one followed by its subtasks.
    for (const [tid, needs] of made) for (const n of needs) if (made[n]) db.run('INSERT INTO needs VALUES(?,?)', tid, made[n][0]);
    return id;
  }
  // The reverse: dates become days after the project's earliest date. People, comments, files and GitHub links stay behind.
  function toTemplate(p) {
    const sections = db.all('SELECT id,name FROM sections WHERE project_id=? ORDER BY pos,id', p.id);
    // A finished round of a repeating task is left out, since its open successor is in the project too.
    const own = db.all('SELECT * FROM tasks WHERE project_id=? AND gh_number IS NULL AND repeat_next IS NULL ORDER BY pos,id', p.id);
    const tops = own.filter((t) => !t.parent_id), rows = own.filter((t) => !t.parent_id || tops.some((x) => x.id === t.parent_id));
    const first = rows.flatMap((t) => [t.start, t.due]).filter(Boolean).sort()[0];
    const days = (d) => (d ? Math.round((Date.parse(d) - Date.parse(first)) / DAY) : undefined);
    const fields = db.all('SELECT * FROM fields WHERE project_id=? ORDER BY pos,id', p.id);
    const order = tops.flatMap((t) => [t.id, ...rows.filter((s) => s.parent_id === t.id).map((s) => s.id)]);
    const pack = (t) => ({ fields: db.all('SELECT field_id id,value FROM field_values WHERE task_id=?', t.id).map((v) => [fields.findIndex((f) => f.id === v.id), v.value]).filter(([i]) => i >= 0), needs: db.all('SELECT needs_id id FROM needs WHERE task_id=?', t.id).map((n) => order.indexOf(n.id)).filter((n) => n >= 0), title: t.title, notes: t.notes || undefined, priority: t.priority || undefined, labels: JSON.parse(t.labels), estimate: t.estimate || undefined, start: days(t.start), due: days(t.due), repeat: t.repeat || undefined });
    return {
      description: p.description, ideas: p.ideas, sections: sections.map((s) => s.name), fields: fields.map((f) => ({ name: f.name, type: f.type, options: JSON.parse(f.options), shown: f.shown })),
      tasks: tops.map((t) => ({ ...pack(t), section: sections.findIndex((s) => s.id === t.section_id), subtasks: rows.filter((s) => s.parent_id === t.id).map(pack) })),
    };
  }
  const summary = (t) => ({
    id: t.id, name: t.name, about: t.about || t.description || '', sections: t.sections, tasks: t.tasks.length, ideas: !!t.ideas,
    dated: t.tasks.some((x) => [x, ...(x.subtasks || [])].some((y) => Number.isInteger(y.due) || Number.isInteger(y.start))),
  });

  // ---- labels ----
  const teamLabels = (teamId) => db.all('SELECT DISTINCT j.value name FROM tasks t JOIN projects p ON p.id=t.project_id, json_each(t.labels) j WHERE p.team_id=? ORDER BY j.value COLLATE NOCASE', teamId).map((l) => l.name);
  function labelsOf(teamId, v) {
    if (!Array.isArray(v) || v.length > 10) fail(400, 'A task can have up to 10 labels.');
    const known = new Map(teamLabels(teamId).map((l) => [l.toLowerCase(), l])), out = new Map();
    // Reuse the team's spelling, so "Bug" and "bug" stay one label.
    for (const l of v.map((x) => text(x, 'Label', 30))) if (!out.has(l.toLowerCase())) out.set(l.toLowerCase(), known.get(l.toLowerCase()) || l);
    return JSON.stringify([...out.values()]);
  }

  // GitHub trouble must not lose a local change, so report it beside the result.
  async function tryGitHub(fn) {
    try { await fn(); return null; } catch (e) { if (e instanceof GitHubError) return e.message; throw e; }
  }

  // ---- inbox ----
  const post = (kind, from, to, body, taskId = null, replyTo = null, projectId = null, commentId = null) =>
    db.insert('INSERT INTO messages(kind,from_id,to_id,body,task_id,reply_to,project_id,comment_id,created) VALUES(?,?,?,?,?,?,?,?,?)', kind, from, to, body, taskId, replyTo, projectId, commentId, now());
  function tellAssignee(user, taskId, title, assignee) {
    if (assignee && assignee !== user.id) post('assigned', user.id, assignee, title, taskId);
  }
  // Finds @Full Name, or @First when only one team member has that first name.
  function mentions(body, members) {
    const found = [], first = (m) => m.name.split(/\s+/)[0], low = (s) => s.toLowerCase();
    const names = [...members.map((m) => [m.name, m.id]), ...members.filter((m) => members.filter((x) => low(first(x)) === low(first(m))).length === 1).map((m) => [first(m), m.id])]
      .sort((a, b) => b[0].length - a[0].length);
    for (const { index } of body.matchAll(/(?<![\p{L}\p{N}._-])@/gu)) {
      const rest = body.slice(index + 1), hit = names.find(([n]) => low(rest.slice(0, n.length)) === low(n) && !/^[\p{L}\p{N}]/u.test(rest.slice(n.length)));
      if (hit) found.push({ id: hit[1], text: body.slice(index, index + 1 + hit[0].length) });
    }
    return found;
  }
  const membersOf = (teamId) => db.all('SELECT u.id,u.name FROM team_members m JOIN users u ON u.id=m.user_id WHERE m.team_id=? AND u.disabled=0', teamId);
  const canSee = (userId, teamId) => { const u = db.get('SELECT id,is_admin FROM users WHERE id=? AND disabled=0', userId); return !!u && !!roleIn(u, teamId); };
  const guestsOf = (projectId) => db.all('SELECT u.id,u.name,u.email,g.can FROM project_guests g JOIN users u ON u.id=g.user_id WHERE g.project_id=? AND u.disabled=0 ORDER BY u.name COLLATE NOCASE', projectId);
  const namesIn = (p) => [...membersOf(p.team_id), ...guestsOf(p.id)];
  // People mentioned in a comment, and everyone already involved in the task, hear about it.
  function tellAboutComment(user, t, p, commentId, body) {
    const named = new Set(mentions(body, namesIn(p)).map((m) => m.id)), guests = guestsOf(p.id);
    const involved = new Set([...named, t.assignee_id, t.created_by, ...db.all('SELECT DISTINCT user_id FROM comments WHERE task_id=?', t.id).map((c) => c.user_id)]);
    for (const id of involved) if (id && id !== user.id && (canSee(id, p.team_id) || guests.some((g) => g.id === id))) post(named.has(id) ? 'mention' : 'comment', user.id, id, '', t.id, null, null, commentId);
  }

  // ---- tasks waiting on other tasks ----
  // Runs when a task is completed: tells people whose task was waiting only on this one.
  function release(id, user = null) {
    for (const t of db.all(`SELECT t.id,COALESCE(t.assignee_id,t.created_by) who,p.team_id FROM needs n JOIN tasks t ON t.id=n.task_id JOIN projects p ON p.id=t.project_id
      WHERE n.needs_id=? AND t.completed IS NULL AND p.archived=0 AND NOT EXISTS(SELECT 1 FROM needs m JOIN tasks b ON b.id=m.needs_id WHERE m.task_id=t.id AND b.completed IS NULL)`, id)) {
      if (!t.who || t.who === user?.id || !canSee(t.who, t.team_id)) continue;
      if (!db.get("SELECT 1 FROM messages WHERE kind='ready' AND to_id=? AND task_id=? AND read IS NULL AND to_hidden=0", t.who, t.id)) post('ready', user?.id || null, t.who, '', t.id);
    }
  }

  // ---- reminders ----
  const offsiteFile = path.join(dataDir, 'offsite-backup');
  // Written by deploy/pull-backup.sh after a copy has been checked on the other machine.
  const offsiteAt = () => { try { const s = fs.readFileSync(offsiteFile, 'utf8').trim(); return Number.isNaN(Date.parse(s)) ? null : new Date(s).toISOString(); } catch { return null; } };
  const tellOnce = (kind, to, body, taskId = null) => {
    if (!db.get('SELECT 1 FROM messages WHERE kind=? AND to_id=? AND body=? AND task_id IS ?', kind, to, body, taskId)) post(kind, null, to, body, taskId);
  };
  // Runs once each morning. Goes to the assignee, or to whoever added the task when nobody is assigned.
  function remind(at = new Date()) {
    const today = dayOf(at), tomorrow = dayOf(new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1));
    if (at.getHours() < REMIND_HOUR || db.get("SELECT value FROM meta WHERE key='reminded'")?.value === today) return false;
    db.tx(() => {
      db.run("INSERT INTO meta VALUES('reminded',?) ON CONFLICT DO UPDATE SET value=excluded.value", today);
      for (const t of db.all(`SELECT t.id,t.due,COALESCE(t.assignee_id,t.created_by) who,p.team_id FROM tasks t JOIN projects p ON p.id=t.project_id
        WHERE t.completed IS NULL AND p.archived=0 AND t.due<=? ORDER BY t.due DESC,t.id`, tomorrow)) {
        if (t.who && canSee(t.who, t.team_id)) tellOnce(t.due < today ? 'overdue' : 'due', t.who, t.due, t.id);
      }
      // On Mondays, team admins hear that last week's report is ready, if there is anything in it.
      if (at.getDay() === 1) {
        const last = dayOf(new Date(at.getFullYear(), at.getMonth(), at.getDate() - 7));
        for (const u of db.all("SELECT DISTINCT u.id,u.is_admin FROM users u JOIN team_members m ON m.user_id=u.id WHERE m.role='admin' AND u.disabled=0")) {
          if (report(u, 'all', last, today).projects.some((p) => p.completed.length || p.late.length || p.next.length)) tellOnce('report', u.id, last);
        }
      }
      const copied = offsiteAt();
      if (copied && at - new Date(copied) > 3 * DAY) for (const u of db.all('SELECT id FROM users WHERE is_admin=1 AND disabled=0')) tellOnce('backup', u.id, copied);
    });
    return true;
  }

  // ---- repeating tasks ----
  // Both run inside a transaction. Completing a repeating task adds the next one, which carries the repeat on.
  function startNext(id) {
    const t = db.get('SELECT * FROM tasks WHERE id=?', id), due = t.repeat && t.due && nextDue(t.due, t.repeat, t.repeat_day, dayOf(new Date()));
    if (!due) return null;
    const shift = Math.round((Date.parse(due) - Date.parse(t.due)) / DAY);
    const was = db.get('SELECT name FROM sections WHERE id=?', t.section_id);
    const section = was.name.toLowerCase() === 'done' ? db.get('SELECT id FROM sections WHERE project_id=? ORDER BY pos,id LIMIT 1', t.project_id).id : t.section_id;
    const copy = (x, o) => db.as({ quiet: true }, () => { const made = db.insert('INSERT INTO tasks(project_id,section_id,parent_id,title,notes,assignee_id,priority,labels,estimate,start,due,pos,created_by,created,repeat,repeat_day) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      x.project_id, o.section, o.parent, x.title, x.notes, x.assignee_id, x.priority, x.labels, x.estimate, plusDays(x.start, shift), plusDays(x.due, shift), nextPos(x.project_id), x.created_by, now(), x.repeat, x.repeat_day); db.run('INSERT INTO field_values SELECT ?,field_id,value FROM field_values WHERE task_id=?', made, x.id); return made; });
    const next = copy(t, { section, parent: null });
    for (const s of db.all('SELECT * FROM tasks WHERE parent_id=? ORDER BY pos,id', id)) copy(s, { section: null, parent: next });
    db.run('UPDATE tasks SET repeat=NULL,repeat_next=? WHERE id=?', next, id);
    return due;
  }
  // Reopening takes the next one away again, unless someone has already worked on it.
  function undoNext(id) {
    const t = db.get('SELECT * FROM tasks WHERE id=?', id), n = t.repeat_next && db.get('SELECT * FROM tasks WHERE id=?', t.repeat_next);
    if (!n) return;
    const count = (x) => db.get('SELECT COUNT(*) n FROM tasks WHERE parent_id=?', x).n;
    const extra = (x) => JSON.stringify(db.all('SELECT field_id,value FROM field_values WHERE task_id=? ORDER BY field_id', x));
    const untouched = !n.completed && extra(n.id) === extra(id) && !n.gh_number && !db.get('SELECT 1 FROM needs WHERE ? IN (task_id,needs_id)', n.id) && ['title', 'notes', 'assignee_id', 'priority', 'labels', 'estimate', 'project_id'].every((k) => n[k] === t[k]) && count(n.id) === count(id)
      && !db.get(`SELECT 1 FROM tasks x WHERE (x.id=? OR x.parent_id=?) AND ((x.parent_id IS NOT NULL AND x.completed IS NOT NULL)
        OR EXISTS(SELECT 1 FROM comments c WHERE c.task_id=x.id) OR EXISTS(SELECT 1 FROM files f WHERE f.task_id=x.id) OR EXISTS(SELECT 1 FROM time_entries e WHERE e.task_id=x.id) OR EXISTS(SELECT 1 FROM timers m WHERE m.task_id=x.id))`, n.id, n.id);
    if (untouched) { db.run('DELETE FROM tasks WHERE id=?', n.id); db.run('UPDATE tasks SET repeat=?,repeat_day=? WHERE id=?', n.repeat, n.repeat_day, id); }
    db.run('UPDATE tasks SET repeat_next=NULL WHERE id=?', id);
  }
  const repeatOf = (v, due, parent) => {
    if (!v) return null;
    if (parent) fail(400, 'Only a top-level task can repeat. Its subtasks repeat with it.');
    if (!due) fail(400, 'A repeating task needs a due date.');
    return oneOf(v, REPEATS, 'Repeat');
  };
  const dayNumber = (due) => (due ? Number(due.slice(8)) : null);

  // People you share a team with. The site admin can write to everyone.
  const people = (user) => db.all(`SELECT u.id,u.name FROM users u WHERE u.disabled=0 AND u.id<>? AND (?=1 OR u.id IN
    (SELECT b.user_id FROM team_members a JOIN team_members b ON b.team_id=a.team_id WHERE a.user_id=?)) ORDER BY u.name COLLATE NOCASE`, user.id, user.is_admin, user.id);

  // Start and due stay in order: changing one past the other pulls the other along.
  function dates(b, old = {}) {
    const out = {};
    if ('start' in b) out.start = dateOf(b.start);
    if ('due' in b) out.due = dateOf(b.due);
    const start = 'start' in out ? out.start : old.start, due = 'due' in out ? out.due : old.due;
    if (start && due && start > due) {
      if ('start' in out && 'due' in out) fail(400, 'The start date must not be after the due date.');
      if ('start' in out) out.due = start; else out.start = due;
    }
    return out;
  }
  // The project whose GitHub link a task follows: its own, or the one it was moved from.
  const linkProject = (t, p) => (t.gh_home ? db.get('SELECT * FROM projects WHERE id=?', t.gh_home) : p);

  const TASK = `SELECT t.*, u.name assignee,
    (SELECT COUNT(*) FROM files f WHERE f.task_id=t.id) files,
    (SELECT COALESCE(SUM(e.minutes),0) FROM time_entries e WHERE e.task_id=t.id OR e.task_id IN (SELECT s.id FROM tasks s WHERE s.parent_id=t.id)) tracked,
    (SELECT json_group_array(json_object('id',f.id,'name',f.name,'type',f.type,'shown',f.shown,'value',v.value,'text',
      CASE f.type WHEN 'choice' THEN (SELECT json_extract(o.value,'$.name') FROM json_each(f.options) o WHERE json_extract(o.value,'$.id')=v.value) ELSE v.value END) ORDER BY f.pos,f.id)
      FROM field_values v JOIN fields f ON f.id=v.field_id WHERE v.task_id=t.id AND f.project_id=t.project_id) fields,
    (SELECT x.title FROM tasks x WHERE x.id=t.parent_id) parent,
    (SELECT x.name FROM sections x WHERE x.id=COALESCE(t.section_id,(SELECT y.section_id FROM tasks y WHERE y.id=t.parent_id))) section,
    (SELECT COUNT(*) FROM comments c WHERE c.task_id=t.id) comments,
    (SELECT COUNT(*) FROM tasks s WHERE s.parent_id=t.id) subtasks,
    (SELECT COUNT(*) FROM tasks s WHERE s.parent_id=t.id AND s.completed IS NOT NULL) subtasks_done,
    (SELECT COUNT(*) FROM needs n JOIN tasks b ON b.id=n.needs_id WHERE n.task_id=t.id AND b.completed IS NULL) waiting,
    (SELECT COALESCE(SUM(s.estimate),0) FROM tasks s WHERE s.parent_id=t.id) sub_estimate,
    (SELECT COALESCE(SUM(s.estimate),0) FROM tasks s WHERE s.parent_id=t.id AND s.completed IS NULL) sub_left,
    (t.completed IS NULL AND EXISTS(SELECT 1 FROM needs n JOIN tasks b ON b.id=n.needs_id WHERE n.task_id=t.id AND b.completed IS NULL AND b.due>COALESCE(t.start,t.due))) clash,
    (SELECT l.state FROM gh_links l WHERE l.project_id=COALESCE(t.gh_home,t.project_id) AND l.repo=t.gh_repo AND l.number=t.gh_number AND l.kind='pr'
      ORDER BY CASE l.state WHEN 'open' THEN 0 WHEN 'draft' THEN 1 WHEN 'merged' THEN 2 ELSE 3 END LIMIT 1) gh_work
    FROM tasks t LEFT JOIN users u ON u.id=t.assignee_id`;

  const rules = createRules(db, { fail, text, post, release, startNext, labelsOf, dayOf, plusDays, now });
  const runRules = rules.run;
  rules.run = (id, before, by = null) => db.as({ user: by?.id, how: 'rule' }, () => runRules(id, before, by));
  // Closes the issue of a task that a rule completed. Returns what went wrong, if anything.
  async function pushDone(id) {
    const t = db.get('SELECT * FROM tasks WHERE id=?', id), linked = t?.gh_number && linkProject(t, db.get('SELECT * FROM projects WHERE id=?', t.project_id));
    return linked && linked.gh_push && t.gh_repo === linked.gh_repo ? tryGitHub(() => gh.push(linked, t, { completed: true })) : null;
  }
  const notPushed = (why) => (why ? `Saved here, but not on GitHub: ${why}` : null);

  const routes = [];
  const route = (method, pattern, handler, open = false, raw = false) =>
    routes.push({ method, re: new RegExp(`^${pattern.replace(/:id/g, '(\\d{1,12})')}$`), handler, open, raw });

  // ---- account ----
  route('GET', '/api/status', () => ({ needsSetup: needsSetup() }), true);
  route('POST', '/api/setup', async (ctx) => {
    const b = ctx.body;
    throttle(`setup:${ctx.ip}`, 10);
    if (!needsSetup()) fail(400, 'Setup is already done. Sign in instead.');
    if (sha(b.code) !== sha(fs.readFileSync(setupFile, 'utf8').trim())) { missed(`setup:${ctx.ip}`); fail(403, 'That setup link is not valid.'); }
    const name = text(b.name, 'Name', 80), email = emailOf(b.email), teamName = text(b.team, 'Team name', 80);
    const pass = await hashPassword(passwordOf(b.password));
    const id = db.tx(() => {
      if (!needsSetup()) fail(400, 'Setup is already done. Sign in instead.');
      const uid = db.insert('INSERT INTO users(email,name,pass,is_admin,created) VALUES(?,?,?,1,?)', email, name, pass, now());
      const tid = db.insert('INSERT INTO teams(name,created) VALUES(?,?)', teamName, now());
      db.run("INSERT INTO team_members VALUES(?,?,'admin')", tid, uid);
      return uid;
    });
    fs.rmSync(setupFile, { force: true });
    startSession(ctx, id);
    return { ok: true };
  }, true);
  const decoy = hashPassword(newToken());
  route('POST', '/api/login', async (ctx) => {
    const email = text(ctx.body.email, 'Email', 200).toLowerCase();
    const pw = typeof ctx.body.password === 'string' ? ctx.body.password.slice(0, 200) : '';
    const keys = [`ip:${ctx.ip}`, `user:${ctx.ip}:${email}`];
    throttle(keys[0], 50); throttle(keys[1], 10);
    const u = db.get('SELECT * FROM users WHERE email=?', email);
    const ok = await checkPassword(pw, u ? u.pass : await decoy);
    if (!u || !ok || u.disabled) { missed(...keys); fail(401, 'Email or password is incorrect.'); }
    attempts.delete(keys[1]);
    startSession(ctx, u.id);
    return { ok: true };
  }, true);
  route('POST', '/api/logout', (ctx) => {
    if (ctx.session) db.run('DELETE FROM sessions WHERE hash=?', ctx.session);
    setCookie(ctx, '', 0);
    return { ok: true };
  }, true);
  route('POST', '/api/password', async (ctx) => {
    const key = `pw:${ctx.user.id}`;
    throttle(key, 10);
    const row = db.get('SELECT pass FROM users WHERE id=?', ctx.user.id);
    if (!(await checkPassword(String(ctx.body.current || '').slice(0, 200), row.pass))) { missed(key); fail(400, 'Your current password is incorrect.'); }
    db.run('UPDATE users SET pass=? WHERE id=?', await hashPassword(passwordOf(ctx.body.next)), ctx.user.id);
    db.run('DELETE FROM sessions WHERE user_id=? AND hash<>?', ctx.user.id, ctx.session);
    return { ok: true };
  });
  route('GET', '/api/me', ({ user }) => {
    const teams = user.is_admin
      ? db.all("SELECT id,name,'admin' role FROM teams ORDER BY name COLLATE NOCASE")
      : db.all('SELECT t.id,t.name,m.role FROM teams t JOIN team_members m ON m.team_id=t.id WHERE m.user_id=? ORDER BY t.name COLLATE NOCASE', user.id);
    for (const t of teams) {
      t.members = db.all('SELECT u.id,u.name,u.email,u.week,m.role FROM team_members m JOIN users u ON u.id=m.user_id WHERE m.team_id=? ORDER BY u.name COLLATE NOCASE', t.id);
      t.labels = teamLabels(t.id);
      t.projects = db.all(`SELECT p.id,p.name,p.color,p.archived,p.gh_repo,EXISTS(SELECT 1 FROM favorites f WHERE f.project_id=p.id AND f.user_id=?) fav,
        (SELECT COUNT(*) FROM tasks k WHERE k.project_id=p.id AND k.completed IS NULL AND k.parent_id IS NULL) open
        FROM projects p WHERE p.team_id=? ORDER BY p.archived,p.name COLLATE NOCASE`, user.id, t.id);
    }
    const unread = db.get('SELECT COUNT(*) n FROM messages WHERE to_id=? AND read IS NULL AND to_hidden=0', user.id).n;
    const filters = db.all('SELECT id,name,query FROM filters WHERE user_id=? ORDER BY name', user.id).map((f) => ({ id: f.id, name: f.name, query: JSON.parse(f.query) }));
    return { user, teams, unread, colors: COLORS, filters, ...extras.me(user) };
  });

  route('POST', '/api/me/onboarding', ({ user, body }) => {
    if (body.toured) db.run('UPDATE users SET toured=? WHERE id=?', now(), user.id);
    if (body.onboarded) db.run('UPDATE users SET onboarded=? WHERE id=?', now(), user.id);
    return { ok: true };
  });

  // ---- invite and reset links ----
  route('POST', '/api/link', ({ body, user }) => {
    const l = link(body.token);
    const u = l.kind === 'reset' ? db.get('SELECT email FROM users WHERE id=?', l.user_id) : l;
    return {
      kind: l.kind, email: u.email, role: l.role,
      team: l.team_id ? db.get('SELECT name FROM teams WHERE id=?', l.team_id).name : null,
      project: l.project_id ? db.get('SELECT name FROM projects WHERE id=?', l.project_id).name : null,
      hasAccount: l.kind === 'invite' && !!db.get('SELECT 1 FROM users WHERE email=?', l.email),
      signedIn: !!user && user.email === u.email,
    };
  }, true);
  route('POST', '/api/link/accept', async (ctx) => {
    const { body: b, user } = ctx;
    const l = link(b.token);
    const use = () => { if (!db.run('DELETE FROM links WHERE id=?', l.id).changes) fail(404, 'This link was already used.'); };
    if (l.kind === 'reset') {
      const pass = await hashPassword(passwordOf(b.password));
      db.tx(() => {
        use();
        db.run('UPDATE users SET pass=? WHERE id=?', pass, l.user_id);
        db.run('DELETE FROM sessions WHERE user_id=?', l.user_id);
      });
      if (!db.get('SELECT disabled FROM users WHERE id=?', l.user_id).disabled) startSession(ctx, l.user_id);
      return { ok: true };
    }
    const existing = db.get('SELECT * FROM users WHERE email=?', l.email);
    if (existing) {
      if (existing.disabled) fail(403, 'This account is turned off. Contact the site admin.');
      if (user?.id !== existing.id) {
        const key = `user:${ctx.ip}:${l.email}`;
        throttle(key, 10);
        if (!(await checkPassword(String(b.password || '').slice(0, 200), existing.pass))) { missed(key); fail(401, 'That password is incorrect.'); }
      }
      db.tx(() => { use(); join(l, existing.id); });
      if (user?.id !== existing.id) startSession(ctx, existing.id);
      return { ok: true };
    }
    const name = text(b.name, 'Name', 80);
    const pass = await hashPassword(passwordOf(b.password));
    const id = db.tx(() => {
      use();
      const uid = db.insert('INSERT INTO users(email,name,pass,created) VALUES(?,?,?,?)', l.email, name, pass, now());
      join(l, uid);
      return uid;
    });
    startSession(ctx, id);
    return { ok: true };
  }, true);

  // ---- teams ----
  route('POST', '/api/teams', ({ user, body }) => {
    siteAdmin(user);
    const name = text(body.name, 'Team name', 80);
    return db.tx(() => {
      const id = db.insert('INSERT INTO teams(name,created) VALUES(?,?)', name, now());
      db.run("INSERT INTO team_members VALUES(?,?,'admin')", id, user.id);
      return { id };
    });
  });
  route('PATCH', '/api/teams/:id', ({ user, body }, id) => {
    team(user, id, true);
    db.run('UPDATE teams SET name=? WHERE id=?', text(body.name, 'Team name', 80), id);
    return { ok: true };
  });
  route('DELETE', '/api/teams/:id', ({ user }, id) => {
    siteAdmin(user); team(user, id);
    if (db.get('SELECT 1 FROM projects WHERE team_id=? LIMIT 1', id)) fail(400, 'Delete this team\'s projects first.');
    db.run('DELETE FROM teams WHERE id=?', id);
    return { ok: true };
  });
  route('GET', '/api/teams/:id/manage', ({ user }, id) => {
    team(user, id, true);
    return {
      invites: db.all("SELECT id,email,role,created,expires FROM links WHERE kind='invite' AND team_id=? AND project_id IS NULL AND expires>? ORDER BY id DESC", id, Date.now()),
      github: db.get('SELECT login,created FROM github WHERE team_id=?', id) || null,
    };
  });
  route('POST', '/api/teams/:id/invites', ({ user, body }, id) => {
    team(user, id, true);
    const email = emailOf(body.email), role = oneOf(body.role, ['admin', 'member'], 'Role');
    if (db.get('SELECT 1 FROM team_members m JOIN users u ON u.id=m.user_id WHERE m.team_id=? AND u.email=?', id, email)) fail(400, 'That person is already in this team.');
    db.run("DELETE FROM links WHERE kind='invite' AND team_id=? AND project_id IS NULL AND email=?", id, email);
    return makeLink('invite', user.id, 7, { teamId: id, email, role });
  });
  route('DELETE', '/api/invites/:id', ({ user }, id) => {
    const l = db.get("SELECT team_id FROM links WHERE id=? AND kind='invite'", id) || fail(404, 'Invite not found.');
    team(user, l.team_id, true);
    db.run('DELETE FROM links WHERE id=?', id);
    return { ok: true };
  });
  route('PATCH', '/api/teams/:id/members/:id', ({ user, body }, id, uid) => {
    team(user, id, true);
    const role = oneOf(body.role, ['admin', 'member'], 'Role');
    db.tx(() => {
      if (role === 'member') keepOneAdmin(id, uid);
      db.run('UPDATE team_members SET role=? WHERE team_id=? AND user_id=?', role, id, uid);
    });
    return { ok: true };
  });
  route('DELETE', '/api/teams/:id/members/:id', ({ user }, id, uid) => {
    team(user, id, uid !== user.id);
    db.tx(() => {
      keepOneAdmin(id, uid);
      db.run('DELETE FROM team_members WHERE team_id=? AND user_id=?', id, uid);
      db.run('DELETE FROM project_guests WHERE user_id=? AND project_id IN (SELECT id FROM projects WHERE team_id=?)', uid, id);
      db.run('UPDATE tasks SET assignee_id=NULL WHERE assignee_id=? AND project_id IN (SELECT id FROM projects WHERE team_id=?)', uid, id);
    });
    return { ok: true };
  });

  // ---- GitHub connection ----
  route('PUT', '/api/teams/:id/github', async ({ user, body }, id) => {
    team(user, id, true);
    const token = text(body.token, 'Token', 400);
    if (!/^[\w-]+$/.test(token)) fail(400, 'That does not look like a GitHub token.');
    const login = await gh.whoami(token);
    db.run('INSERT INTO github VALUES(?,?,?,?) ON CONFLICT DO UPDATE SET token_enc=excluded.token_enc,login=excluded.login,created=excluded.created', id, db.encrypt(token), login, now());
    return { login };
  });
  route('DELETE', '/api/teams/:id/github', ({ user }, id) => {
    team(user, id, true);
    db.run('DELETE FROM github WHERE team_id=?', id);
    return { ok: true };
  });
  route('GET', '/api/teams/:id/github/repos', async ({ user }, id) => {
    team(user, id, true);
    const linked = new Set(db.all('SELECT gh_repo FROM projects WHERE team_id=? AND gh_repo IS NOT NULL', id).map((r) => r.gh_repo));
    return (await gh.repos(id)).map((r) => ({ ...r, linked: linked.has(r.name) }));
  });
  route('POST', '/api/teams/:id/github/import', async ({ user, body }, id) => {
    team(user, id, true);
    if (!Array.isArray(body.repos) || !body.repos.length || body.repos.length > 50) fail(400, 'Choose between 1 and 50 repositories.');
    const wanted = new Set(body.repos);
    const repos = (await gh.repos(id)).filter((r) => wanted.has(r.name));
    const ids = db.tx(() => repos
      .filter((r) => !db.get('SELECT 1 FROM projects WHERE team_id=? AND gh_repo=?', id, r.name))
      .map((r, i) => createProject(id, r.name.split('/')[1], COLORS[i % COLORS.length], r.description, r.name)));
    const errors = [];
    for (const pid of ids) {
      const e = await tryGitHub(() => gh.sync(pid));
      if (e) errors.push(`${db.get('SELECT gh_repo FROM projects WHERE id=?', pid).gh_repo}: ${e}`);
    }
    return { ids, errors };
  });

  // ---- projects ----
  route('POST', '/api/teams/:id/projects', ({ user, body }, id) => {
    team(user, id);
    const name = text(body.name, 'Project name', 120), color = oneOf(body.color || 'green', COLORS, 'Color');
    if (!body.template) return { id: db.tx(() => createProject(id, name, color)) };
    const start = dateOf(body.start ?? null), own = /^t(\d{1,12})$/.exec(body.template);
    const saved = own && db.get('SELECT data FROM templates WHERE id=? AND team_id=?', Number(own[1]), id);
    const data = own ? saved && JSON.parse(saved.data) : TEMPLATES.find((t) => t.id === body.template);
    if (!data) fail(400, 'That template no longer exists.');
    return { id: db.tx(() => fromTemplate(user, id, name, color, data, start)) };
  });
  route('GET', '/api/teams/:id/templates', ({ user }, id) => {
    const { role } = team(user, id);
    return {
      builtin: TEMPLATES.map(summary),
      saved: db.all('SELECT * FROM templates WHERE team_id=? ORDER BY name COLLATE NOCASE', id)
        .map((t) => ({ ...summary({ ...JSON.parse(t.data), id: `t${t.id}`, name: t.name }), canDelete: role === 'admin' || t.created_by === user.id })),
    };
  });
  route('POST', '/api/projects/:id/template', ({ user, body }, id) => {
    const p = project(user, id), name = text(body.name, 'Template name', 80), data = toTemplate(p);
    if (data.tasks.length > 500) fail(400, 'A template can hold up to 500 tasks.');
    if (db.get('SELECT 1 FROM templates WHERE team_id=? AND name=? COLLATE NOCASE', p.team_id, name)) fail(400, 'Your team already has a template with that name.');
    const skipped = db.get('SELECT COUNT(*) n FROM tasks WHERE project_id=? AND gh_number IS NOT NULL', id).n;
    return { id: db.insert('INSERT INTO templates(team_id,name,data,created_by,created) VALUES(?,?,?,?,?)', p.team_id, name, JSON.stringify(data), user.id, now()), skipped };
  });
  route('DELETE', '/api/templates/:id', ({ user }, id) => {
    const t = db.get('SELECT * FROM templates WHERE id=?', id), role = t && roleIn(user, t.team_id);
    if (!role) fail(404, 'Template not found.');
    if (role !== 'admin' && t.created_by !== user.id) fail(403, 'Only the person who saved a template or a team admin can delete it.');
    db.run('DELETE FROM templates WHERE id=?', id);
    return { ok: true };
  });

  // ---- saved filters ----
  route('POST', '/api/filters', ({ user, body: b }) => {
    const query = {};
    for (const k of ['who', 'priority', 'label', 'due']) { const v = text(b[k], 'Filter', 60, { optional: true }); if (v) query[k] = v; }
    if (!Object.keys(query).length) fail(400, 'Choose something to filter by first.');
    const name = text(b.name, 'Filter name', 60);
    if (db.get('SELECT COUNT(*) n FROM filters WHERE user_id=?', user.id).n >= 50) fail(400, 'You can save up to 50 filters.');
    db.run('INSERT INTO filters(user_id,name,query) VALUES(?,?,?) ON CONFLICT DO UPDATE SET name=excluded.name,query=excluded.query', user.id, name, JSON.stringify(query));
    return { ok: true };
  });
  route('DELETE', '/api/filters/:id', ({ user }, id) => {
    if (!db.run('DELETE FROM filters WHERE id=? AND user_id=?', id, user.id).changes) fail(404, 'Filter not found.');
    return { ok: true };
  });

  // ---- brainstorming ----
  const ideasOf = (user, projectId) => db.all(`SELECT i.id,i.user_id,i.body,i.created,i.task_id,u.name author,t.title task,
    (SELECT COUNT(*) FROM idea_votes v WHERE v.idea_id=i.id) votes,
    (SELECT group_concat(x.name,', ') FROM idea_votes v JOIN users x ON x.id=v.user_id WHERE v.idea_id=i.id) voters,
    EXISTS(SELECT 1 FROM idea_votes v WHERE v.idea_id=i.id AND v.user_id=?) voted
    FROM ideas i LEFT JOIN users u ON u.id=i.user_id LEFT JOIN tasks t ON t.id=i.task_id WHERE i.project_id=? ORDER BY i.task_id IS NOT NULL,votes DESC,i.id DESC`, user.id, projectId);
  const idea = (user, id) => {
    const i = db.get('SELECT * FROM ideas WHERE id=?', id) || fail(404, 'Idea not found.');
    return { i, p: project(user, i.project_id) };
  };
  route('POST', '/api/projects/:id/ideas', ({ user, body }, id) => {
    if (!project(user, id).ideas) fail(400, 'Brainstorming is turned off for this project.');
    return { id: db.insert('INSERT INTO ideas(project_id,user_id,body,created) VALUES(?,?,?,?)', id, user.id, text(body.body, 'Idea', 2000), now()) };
  });
  route('PATCH', '/api/ideas/:id', ({ user, body }, id) => {
    if (idea(user, id).i.user_id !== user.id) fail(403, 'You can only edit your own ideas.');
    db.run('UPDATE ideas SET body=? WHERE id=?', text(body.body, 'Idea', 2000), id);
    return { ok: true };
  });
  route('DELETE', '/api/ideas/:id', ({ user }, id) => {
    const { i, p } = idea(user, id);
    if (i.user_id !== user.id && p.role !== 'admin') fail(403, 'You can only delete your own ideas.');
    return db.tx(() => {
      const kept = trash.keep({ kind: 'idea', table: 'ideas', id, teamId: p.team_id, name: i.body, place: p.name, by: user.id });
      db.run('DELETE FROM ideas WHERE id=?', id);
      return { ok: true, trash: kept };
    });
  });
  route('POST', '/api/ideas/:id/vote', ({ user, body }, id) => {
    idea(user, id);
    if (body.on) db.run('INSERT OR IGNORE INTO idea_votes VALUES(?,?)', id, user.id);
    else db.run('DELETE FROM idea_votes WHERE idea_id=? AND user_id=?', id, user.id);
    return { ok: true };
  });
  route('POST', '/api/ideas/:id/task', ({ user }, id) => {
    const { i, p } = idea(user, id);
    if (i.task_id) fail(400, 'This idea is already a task.');
    const who = db.get('SELECT name FROM users WHERE id=?', i.user_id)?.name, [line] = i.body.split('\n'), whole = i.body.length > line.trim().length || line.length > 200;
    const title = line.length > 200 ? `${line.slice(0, 199).trimEnd()}…` : line.trim();
    return db.tx(() => {
      const tid = db.insert('INSERT INTO tasks(project_id,section_id,title,notes,pos,created_by,created) VALUES(?,(SELECT id FROM sections WHERE project_id=? ORDER BY pos,id LIMIT 1),?,?,?,?,?)',
        p.id, p.id, title, `${whole ? `${i.body}\n\n` : ''}${who ? `Idea from ${who}` : ''}`.trim(), nextPos(p.id), user.id, now());
      db.run('UPDATE ideas SET task_id=? WHERE id=?', tid, id);
      rules.run(tid, null, user);
      return { id: tid };
    });
  });
  route('GET', '/api/projects/:id', ({ user }, id) => {
    const p = view(user, id);
    if (p.role === 'guest') return extras.forGuest.project(p);
    return {
      project: p,
      github: !!db.get('SELECT 1 FROM github WHERE team_id=?', p.team_id),
      ideas: p.ideas ? ideasOf(user, id) : null,
      fields: fieldsOf(id), rules: rules.list(p),
      needs: db.all('SELECT n.task_id,n.needs_id FROM needs n JOIN tasks a ON a.id=n.task_id JOIN tasks b ON b.id=n.needs_id WHERE a.project_id=? AND b.project_id=?', id, id),
      sections: db.all('SELECT id,name FROM sections WHERE project_id=? ORDER BY pos,id', id),
      tasks: db.all(`${TASK} WHERE t.project_id=? AND t.parent_id IS NULL ORDER BY t.pos,t.id`, id),
      subtasks: db.all(`${TASK} WHERE t.project_id=? AND t.parent_id IS NOT NULL ORDER BY t.pos,t.id`, id),
    };
  });
  route('PATCH', '/api/projects/:id', async ({ user, body: b }, id) => {
    const p = project(user, id, ['archived', 'gh_repo', 'gh_push'].some((k) => k in b));
    if ('name' in b) db.run('UPDATE projects SET name=? WHERE id=?', text(b.name, 'Project name', 120), id);
    if ('color' in b) db.run('UPDATE projects SET color=? WHERE id=?', oneOf(b.color, COLORS, 'Color'), id);
    if ('description' in b) db.run('UPDATE projects SET description=? WHERE id=?', text(b.description, 'Description', 5000, { optional: true }), id);
    if ('archived' in b) db.run('UPDATE projects SET archived=? WHERE id=?', b.archived ? 1 : 0, id);
    if ('ideas' in b) db.run('UPDATE projects SET ideas=? WHERE id=?', b.ideas ? 1 : 0, id);
    if ('gh_push' in b) db.run('UPDATE projects SET gh_push=? WHERE id=?', b.gh_push ? 1 : 0, id);
    let warning = null;
    if ('gh_repo' in b) {
      let repo = null;
      if (b.gh_repo) {
        repo = text(b.gh_repo, 'Repository', 200).replace(/^https:\/\/github\.com\//, '').replace(/(\.git)?\/?$/, '');
        if (!/^[A-Za-z0-9-]+\/[\w.-]+$/.test(repo) || /\/\.+$/.test(repo)) fail(400, 'Enter the repository as owner/name.');
        repo = await gh.checkRepo(p.team_id, repo);
      }
      // Tasks moved here from another project linked to the same repository now follow this link.
      if (repo) db.run('UPDATE tasks SET gh_home=NULL WHERE project_id=? AND gh_repo=?', id, repo);
      if (repo !== p.gh_repo) db.run('UPDATE projects SET gh_repo=?,gh_push=0,gh_synced=NULL,gh_error=NULL WHERE id=?', repo, id);
      if (repo) warning = await tryGitHub(() => gh.sync(id));
    }
    return { ok: true, warning };
  });
  route('DELETE', '/api/projects/:id', ({ user }, id) => {
    const p = project(user, id, true);
    return db.tx(() => {
      extras.stopTimers('SELECT id FROM tasks WHERE project_id=?', id);
      const kept = trash.keep({ kind: 'project', table: 'projects', id, teamId: p.team_id, name: p.name, by: user.id });
      db.run('DELETE FROM tasks WHERE project_id=?', id);
      db.run('DELETE FROM projects WHERE id=?', id);
      return { ok: true, trash: kept };
    });
  });
  route('POST', '/api/projects/:id/favorite', ({ user, body }, id) => {
    project(user, id);
    if (body.on) db.run('INSERT OR IGNORE INTO favorites VALUES(?,?)', user.id, id);
    else db.run('DELETE FROM favorites WHERE user_id=? AND project_id=?', user.id, id);
    return { ok: true };
  });
  route('POST', '/api/projects/:id/sync', ({ user }, id) => { project(user, id); return gh.sync(id); });

  // Move tasks, with their subtasks, from other projects of the same team.
  route('GET', '/api/projects/:id/movable', ({ user }, id) => {
    const p = project(user, id);
    return db.all('SELECT t.id,t.title,x.name project,x.color project_color FROM tasks t JOIN projects x ON x.id=t.project_id WHERE x.team_id=? AND x.id<>? AND x.archived=0 AND t.parent_id IS NULL AND t.completed IS NULL ORDER BY x.name COLLATE NOCASE,t.pos,t.id', p.team_id, id);
  });
  route('POST', '/api/projects/:id/bring', async ({ user, body }, id) => {
    const p = project(user, id);
    const ids = Array.isArray(body.task_ids) ? [...new Set(body.task_ids)] : [];
    if (!ids.length || ids.length > 200 || !ids.every(Number.isInteger)) fail(400, 'Choose between 1 and 200 tasks.');
    const sections = db.all('SELECT id,name FROM sections WHERE project_id=? ORDER BY pos,id', id), done = [];
    db.tx(() => {
      let pos = nextPos(id);
      for (const tid of ids) {
        const { t, p: from } = task(user, tid);
        if (t.parent_id) fail(400, 'A subtask moves with its parent task.');
        if (from.team_id !== p.team_id) fail(400, 'Tasks can only move between projects in the same team.');
        if (from.id === id) continue;
        const was = db.get('SELECT name FROM sections WHERE id=?', t.section_id).name.toLowerCase();
        const sec = sections.find((s) => s.name.toLowerCase() === was) || sections[0];
        for (const x of db.all('SELECT * FROM tasks WHERE id=? OR parent_id=?', tid, tid)) {
          let home = null;
          if (x.gh_number) {
            home = x.gh_home || from.id;
            if (p.gh_repo === x.gh_repo) {
              // The new project is linked to the same repository, so it takes over the link.
              if (db.get('SELECT 1 FROM tasks WHERE id<>? AND COALESCE(gh_home,project_id)=? AND gh_repo=? AND gh_number=?', x.id, id, x.gh_repo, x.gh_number)) fail(400, `“${x.title}” is already in ${p.name}.`);
              if (home !== id && db.get('SELECT 1 FROM projects WHERE id=?', home)) db.run('INSERT OR IGNORE INTO gh_ignored VALUES(?,?,?)', home, x.gh_repo, x.gh_number);
              db.run('DELETE FROM gh_ignored WHERE project_id=? AND repo=? AND number=?', id, x.gh_repo, x.gh_number);
              home = null;
            }
          }
          db.run('UPDATE tasks SET project_id=?,section_id=?,pos=?,gh_home=? WHERE id=?', id, x.parent_id ? null : sec.id, pos++, home === id ? null : home, x.id);
          carryFields(x.id, from.id, id);
        }
        if (rules.run(tid, null, user)?.completed) done.push(tid);
      }
    });
    let warning = null;
    for (const tid of done) warning = notPushed(await pushDone(tid)) || warning;
    return { ok: true, warning };
  });

  // ---- custom fields ----
  const FIELD_TYPES = ['text', 'number', 'date', 'choice', 'check'];
  const fieldsOf = (projectId) => db.all('SELECT * FROM fields WHERE project_id=? ORDER BY pos,id', projectId).map((f) => ({ ...f, options: JSON.parse(f.options) }));
  const fieldName = (projectId, v, id = 0) => {
    const name = text(v, 'Field name', 60);
    return db.get('SELECT 1 FROM fields WHERE project_id=? AND name=? COLLATE NOCASE AND id<>?', projectId, name, id) ? fail(400, 'This project already has a field with that name.') : name;
  };
  // Choices keep their id when they are renamed, so tasks follow the new name.
  function optionsOf(v, old = []) {
    if (!Array.isArray(v) || !v.length || v.length > 50) fail(400, 'Add between 1 and 50 choices.');
    let last = Math.max(0, ...old.map((o) => Number(o.id.slice(1))));
    const out = v.map((o) => ({ id: old.some((x) => x.id === o?.id) ? o.id : `c${++last}`, name: text(o?.name, 'Choice', 60) }));
    if (new Set(out.map((o) => o.name.toLowerCase())).size < out.length || new Set(out.map((o) => o.id)).size < out.length) fail(400, 'Two choices have the same name.');
    return out;
  }
  // Checks { fieldId: value } for a task, as [id, text or null to clear].
  function fieldValues(p, given) {
    if (!given || typeof given !== 'object' || Array.isArray(given)) fail(400, 'Those fields are not valid.');
    const known = fieldsOf(p.id);
    return Object.entries(given).map(([id, v]) => {
      const f = known.find((x) => x.id === Number(id)) || fail(400, 'That field is not in this project any more.');
      if (v === null || v === '' || v === false) return [f.id, null];
      if (f.type === 'text') return [f.id, text(v, f.name, 500)];
      if (f.type === 'number') return [f.id, String(Number.isFinite(Number(v)) && typeof v !== 'object' && String(v).trim() ? Number(v) : fail(400, `${f.name} must be a number.`))];
      if (f.type === 'date') return [f.id, dateOf(v)];
      if (f.type === 'choice') return [f.id, f.options.some((o) => o.id === v) ? v : fail(400, `Choose one of the choices for ${f.name}.`)];
      return [f.id, '1'];
    });
  }
  // A task that changes project takes along the values of fields with the same name and type.
  function carryFields(taskId, from, to) {
    const target = fieldsOf(to);
    for (const v of db.all('SELECT f.*,v.value FROM field_values v JOIN fields f ON f.id=v.field_id WHERE v.task_id=? AND f.project_id=?', taskId, from)) {
      const f = target.find((x) => x.type === v.type && x.name.toLowerCase() === v.name.toLowerCase());
      const name = f?.type === 'choice' && JSON.parse(v.options).find((o) => o.id === v.value)?.name.toLowerCase();
      const value = f?.type === 'choice' ? f.options.find((o) => o.name.toLowerCase() === name)?.id : v.value;
      if (f && value) db.run('INSERT INTO field_values VALUES(?,?,?) ON CONFLICT DO UPDATE SET value=excluded.value', taskId, f.id, value);
    }
  }
  const fieldAt = (user, id) => {
    const f = db.get('SELECT * FROM fields WHERE id=?', id) || fail(404, 'Field not found.');
    return { f, p: project(user, f.project_id) };
  };
  route('POST', '/api/projects/:id/fields', ({ user, body: b }, id) => {
    project(user, id);
    if (fieldsOf(id).length >= 20) fail(400, 'A project can have up to 20 fields.');
    const type = oneOf(b.type, FIELD_TYPES, 'Type'), options = type === 'choice' ? optionsOf(b.options) : [];
    return { id: db.insert('INSERT INTO fields(project_id,name,type,options,shown,pos) SELECT ?,?,?,?,?,COALESCE(MAX(pos),0)+1 FROM fields WHERE project_id=?', id, fieldName(id, b.name), type, JSON.stringify(options), b.shown === false ? 0 : 1, id) };
  });
  route('PATCH', '/api/fields/:id', ({ user, body: b }, id) => {
    const { f } = fieldAt(user, id);
    db.tx(() => {
      if ('name' in b) db.run('UPDATE fields SET name=? WHERE id=?', fieldName(f.project_id, b.name, id), id);
      if ('shown' in b) db.run('UPDATE fields SET shown=? WHERE id=?', b.shown ? 1 : 0, id);
      if ('options' in b && f.type === 'choice') {
        const options = JSON.stringify(optionsOf(b.options, JSON.parse(f.options)));
        db.run('UPDATE fields SET options=? WHERE id=?', options, id);
        db.run("DELETE FROM field_values WHERE field_id=? AND value NOT IN (SELECT json_extract(value,'$.id') FROM json_each(?))", id, options);
      }
    });
    return { ok: true };
  });
  route('DELETE', '/api/fields/:id', ({ user }, id) => {
    const { f, p } = fieldAt(user, id);
    return db.tx(() => {
      const kept = trash.keep({ kind: 'field', table: 'fields', id, teamId: p.team_id, name: f.name, place: p.name, by: user.id });
      db.run('DELETE FROM fields WHERE id=?', id);
      return { ok: true, trash: kept };
    });
  });

  // ---- automatic rules ----
  const ruleAt = (user, id) => {
    const r = db.get('SELECT * FROM rules WHERE id=?', id) || fail(404, 'Rule not found.');
    return { r, p: project(user, r.project_id) };
  };
  route('POST', '/api/projects/:id/rules', ({ user, body }, id) => {
    const p = project(user, id), { cause, effects } = rules.check(p, body);
    if (db.get('SELECT COUNT(*) n FROM rules WHERE project_id=?', id).n >= 30) fail(400, 'A project can have up to 30 rules.');
    return { id: db.insert('INSERT INTO rules(project_id,cause,effects,created_by,created) VALUES(?,?,?,?,?)', id, JSON.stringify(cause), JSON.stringify(effects), user.id, now()) };
  });
  route('PATCH', '/api/rules/:id', ({ user, body }, id) => {
    const { p } = ruleAt(user, id);
    if ('cause' in body) { const { cause, effects } = rules.check(p, body); db.run('UPDATE rules SET cause=?,effects=? WHERE id=?', JSON.stringify(cause), JSON.stringify(effects), id); }
    if ('active' in body) db.run('UPDATE rules SET active=? WHERE id=?', body.active ? 1 : 0, id);
    return { ok: true };
  });
  route('DELETE', '/api/rules/:id', ({ user }, id) => {
    const { r, p } = ruleAt(user, id), { text: name } = rules.describe(p, { cause: JSON.parse(r.cause), effects: JSON.parse(r.effects) });
    return db.tx(() => {
      const kept = trash.keep({ kind: 'rule', table: 'rules', id, teamId: p.team_id, name, place: p.name, by: user.id });
      db.run('DELETE FROM rules WHERE id=?', id);
      return { ok: true, trash: kept };
    });
  });

  // ---- sections ----
  route('POST', '/api/projects/:id/sections', ({ user, body }, id) => {
    project(user, id);
    const name = text(body.name, 'Section name', 80);
    return { id: db.insert('INSERT INTO sections(project_id,name,pos) SELECT ?,?,COALESCE(MAX(pos),0)+1 FROM sections WHERE project_id=?', id, name, id) };
  });
  const section = (user, id) => {
    const s = db.get('SELECT * FROM sections WHERE id=?', id) || fail(404, 'Section not found.');
    project(user, s.project_id);
    return s;
  };
  route('PATCH', '/api/sections/:id', ({ user, body }, id) => {
    const s = section(user, id);
    const name = 'name' in body ? text(body.name, 'Section name', 80) : s.name;
    db.tx(() => {
      db.run('UPDATE sections SET name=? WHERE id=?', name, id);
      if (body.move === -1 || body.move === 1) {
        const ids = db.all('SELECT id FROM sections WHERE project_id=? ORDER BY pos,id', s.project_id).map((r) => r.id);
        const i = ids.indexOf(id), j = i + body.move;
        if (j >= 0 && j < ids.length) [ids[i], ids[j]] = [ids[j], ids[i]];
        ids.forEach((x, n) => db.run('UPDATE sections SET pos=? WHERE id=?', n, x));
      }
    });
    return { ok: true };
  });
  route('DELETE', '/api/sections/:id', ({ user }, id) => {
    const s = section(user, id);
    db.tx(() => {
      const other = db.get('SELECT id FROM sections WHERE project_id=? AND id<>? ORDER BY pos,id LIMIT 1', s.project_id, id);
      if (!other) fail(400, 'A project needs at least one section.');
      db.run('UPDATE tasks SET section_id=? WHERE section_id=?', other.id, id);
      db.run('DELETE FROM sections WHERE id=?', id);
    });
    return { ok: true };
  });

  // ---- tasks ----
  const nextPos = (projectId) => db.get('SELECT COALESCE(MAX(pos),0)+1 n FROM tasks WHERE project_id=?', projectId).n;
  route('POST', '/api/projects/:id/tasks', ({ user, body: b }, id) => {
    const p = project(user, id);
    // Pasting several lines into an entry box makes one task per line.
    const titles = (Array.isArray(b.titles) ? b.titles : [b.title]).map((t) => text(t, 'Task name', 500));
    if (!titles.length || titles.length > 200) fail(400, 'Add between 1 and 200 tasks at a time.');
    let parent = null;
    if (b.parent_id) {
      const t = db.get('SELECT id,parent_id FROM tasks WHERE id=? AND project_id=?', Number(b.parent_id), id);
      if (!t || t.parent_id) fail(400, 'Subtasks can only be added to a top-level task.');
      parent = t.id;
    }
    const sec = parent ? null : b.section_id ? sectionOf(id, b.section_id)
      : db.get('SELECT id FROM sections WHERE project_id=? ORDER BY pos,id LIMIT 1', id).id;
    const who = assigneeOf(p.team_id, b.assignee_id ?? null), { start = null, due = null } = dates({ start: b.start ?? null, due: b.due ?? null });
    const repeat = repeatOf(b.repeat, due, parent), estimate = b.estimate ? minutesOf(b.estimate, 1000, 'Estimate') : null;
    const priority = b.priority ? oneOf(b.priority, PRIORITIES, 'Priority') : null;
    const ids = db.tx(() => {
      let pos = nextPos(id);
      return titles.map((t) => {
        const tid = db.insert('INSERT INTO tasks(project_id,section_id,parent_id,title,assignee_id,priority,estimate,start,due,repeat,repeat_day,pos,created_by,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          id, sec, parent, t, who, priority, estimate, start, due, repeat, dayNumber(due), pos++, user.id, now());
        tellAssignee(user, tid, t, who);
        rules.run(tid, null, user);
        return tid;
      });
    });
    return { ids };
  });
  const NEED = 'SELECT t.id,t.title,t.completed,t.start,t.due,t.project_id,p.name project FROM tasks t JOIN projects p ON p.id=t.project_id';
  // What a task could wait on: open tasks of the same team, nearest first.
  route('GET', '/api/tasks/:id/needs', ({ user }, id) => {
    const { t, p } = task(user, id);
    return db.all(`${NEED} WHERE p.team_id=? AND p.archived=0 AND t.completed IS NULL AND t.id<>? AND t.parent_id IS NOT ? AND t.id IS NOT ?
      AND t.id NOT IN (SELECT needs_id FROM needs WHERE task_id=?) ORDER BY p.id<>?,p.name COLLATE NOCASE,t.pos,t.id LIMIT 2000`, p.team_id, id, id, t.parent_id, id, p.id);
  });
  route('POST', '/api/tasks/:id/needs', ({ user, body }, id) => {
    const { t, p } = task(user, id), { t: other, p: from } = task(user, Number(body.needs_id));
    if (from.team_id !== p.team_id) fail(400, 'A task can only wait on tasks in the same team.');
    if (other.id === id) fail(400, 'A task cannot wait on itself.');
    if (other.parent_id === id || t.parent_id === other.id) fail(400, 'A task and its own subtask cannot wait on each other.');
    if (db.get(`WITH RECURSIVE up(id) AS (SELECT needs_id FROM needs WHERE task_id=? UNION SELECT n.needs_id FROM needs n JOIN up ON n.task_id=up.id)
      SELECT 1 FROM up WHERE id=?`, other.id, id)) fail(400, `“${other.title}” is already waiting on this task, so they would wait on each other forever.`);
    db.run('INSERT OR IGNORE INTO needs VALUES(?,?)', id, other.id);
    return { ok: true };
  });
  route('DELETE', '/api/tasks/:id/needs/:id', ({ user }, id, other) => {
    task(user, id);
    db.run('DELETE FROM needs WHERE task_id=? AND needs_id=?', id, other);
    return { ok: true };
  });
  route('GET', '/api/tasks/:id', ({ user }, id) => {
    const { t, p } = viewTask(user, id);
    if (p.role === 'guest') return extras.forGuest.task(p, t);
    return {
      ...extras.taskParts(id),
      task: db.get(`${TASK} WHERE t.id=?`, id),
      project: p,
      fields: fieldsOf(t.project_id),
      parent: t.parent_id ? db.get('SELECT id,title FROM tasks WHERE id=?', t.parent_id) : null,
      needs: db.all(`${NEED} JOIN needs n ON n.needs_id=t.id WHERE n.task_id=? ORDER BY t.completed IS NOT NULL,t.due IS NULL,t.due,t.id`, id),
      neededBy: db.all(`${NEED} JOIN needs n ON n.task_id=t.id WHERE n.needs_id=? ORDER BY t.completed IS NOT NULL,t.due IS NULL,t.due,t.id`, id),
      creator: db.get('SELECT name FROM users WHERE id=?', t.created_by)?.name || null,
      links: t.gh_number ? db.all("SELECT kind,ref,title,url,state,author,at FROM gh_links WHERE project_id=? AND repo=? AND number=? ORDER BY kind='commit',at DESC LIMIT 50", t.gh_home || t.project_id, t.gh_repo, t.gh_number) : [],
      sections: db.all('SELECT id,name FROM sections WHERE project_id=? ORDER BY pos,id', t.project_id),
      subtasks: db.all(`${TASK} WHERE t.parent_id=? ORDER BY t.pos,t.id`, id),
      files: db.all('SELECT f.id,f.name,f.size,f.created,u.name author FROM files f LEFT JOIN users u ON u.id=f.user_id WHERE task_id=? ORDER BY f.id', id),
      comments: db.all('SELECT c.*,u.name author FROM comments c LEFT JOIN users u ON u.id=c.user_id WHERE task_id=? ORDER BY c.id', id)
        .map((c) => ({ ...c, at: mentions(c.body, namesIn(p)).map((m) => m.text) })),
    };
  });
  // Saves a change to one task. What GitHub still has to hear is returned as push, to run once it is saved.
  function change(user, id, b) {
    const { t, p } = task(user, id);
    const set = {};
    if ('title' in b) set.title = text(b.title, 'Task name', 500);
    if ('notes' in b) set.notes = text(b.notes, 'Description', 60000, { optional: true });
    if ('assignee_id' in b) set.assignee_id = assigneeOf(p.team_id, b.assignee_id);
    Object.assign(set, dates(b, t));
    const due = 'due' in set ? set.due : t.due;
    if ('repeat' in b) set.repeat = repeatOf(b.repeat, due, t.parent_id);
    else if (!due && t.repeat) set.repeat = null;
    if (due !== t.due || set.repeat) set.repeat_day = dayNumber(due);
    if ('estimate' in b) set.estimate = b.estimate === null ? null : minutesOf(b.estimate, 1000, 'Estimate');
    if ('labels' in b) set.labels = labelsOf(p.team_id, b.labels);
    if ('priority' in b) set.priority = b.priority ? oneOf(b.priority, PRIORITIES, 'Priority') : null;
    if ('completed' in b) {
      set.completed = b.completed ? t.completed || now() : null;
      if (set.completed !== t.completed) set.completed_by = set.completed ? user.id : null;
    }
    const values = 'fields' in b ? fieldValues(p, b.fields) : [];
    const changed = {};
    let ruled = null;
    let next = db.tx(() => {
      const was = b.undo ? null : rules.snapshot(id);
      const next = save();
      if (!b.undo) ruled = rules.run(id, was, user);
      return ruled?.next || next;
    });
    function save() {
      for (const [k, v] of Object.entries(set)) {
        if (v === t[k]) continue;
        changed[k] = true;
        db.run(`UPDATE tasks SET ${k}=? WHERE id=?`, v, id);
      }
      for (const [f, v] of values) {
        if (v === null) db.run('DELETE FROM field_values WHERE task_id=? AND field_id=?', id, f);
        else db.run('INSERT INTO field_values VALUES(?,?,?) ON CONFLICT DO UPDATE SET value=excluded.value', id, f, v);
      }
      if (changed.assignee_id) tellAssignee(user, id, set.title || t.title, set.assignee_id);
      if (!changed.completed) return null;
      if (!set.completed) return undoNext(id);
      release(id, user);
      return startNext(id);
    }
    if (ruled?.completed) changed.completed = true;
    const linked = t.gh_number && linkProject(t, p);
    const push = linked && linked.gh_push && t.gh_repo === linked.gh_repo ? async () => notPushed(await tryGitHub(() => gh.push(linked, db.get('SELECT * FROM tasks WHERE id=?', id), changed))) : null;
    return { next: next || null, ruled, push };
  }
  const finish = async ({ push, ...r }) => ({ ok: true, ...r, warning: push ? await push() : null });
  route('PATCH', '/api/tasks/:id', ({ user, body }, id) => finish(change(user, id, body)));
  // Place a task in a section, before another task or at the end.
  function place(user, id, b) {
    const { t } = task(user, id);
    if (t.parent_id) fail(400, 'Subtasks stay with their task.');
    // The My tasks board spans projects, so it names the section instead.
    const sec = typeof b.section_name === 'string'
      ? db.get('SELECT id FROM sections WHERE project_id=? AND name=? COLLATE NOCASE ORDER BY pos,id LIMIT 1', t.project_id, b.section_name)?.id || fail(400, `This task's project has no section called “${b.section_name.slice(0, 80)}”.`)
      : sectionOf(t.project_id, b.section_id);
    const ruled = db.tx(() => {
      const was = rules.snapshot(id);
      const ids = db.all('SELECT id FROM tasks WHERE section_id=? AND id<>? ORDER BY pos,id', sec, id).map((r) => r.id);
      const at = b.before_id ? ids.indexOf(b.before_id) : -1;
      ids.splice(at < 0 ? ids.length : at, 0, id);
      db.run('UPDATE tasks SET section_id=? WHERE id=?', sec, id);
      ids.forEach((x, n) => db.run('UPDATE tasks SET pos=? WHERE id=?', n + 1, x));
      return b.undo ? null : rules.run(id, was, user);
    });
    return { ruled, next: ruled?.next || null, push: ruled?.completed ? async () => notPushed(await pushDone(id)) : null };
  }
  route('POST', '/api/tasks/:id/move', ({ user, body }, id) => finish(place(user, id, body)));
  function remove(user, id) {
    const { t, p } = task(user, id);
    return db.tx(() => {
      extras.stopTimers('SELECT id FROM tasks WHERE ? IN (id,parent_id)', id);
      const kept = trash.keep({ kind: 'task', table: 'tasks', id, teamId: p.team_id, name: t.title, place: p.name, by: user.id });
      if (t.gh_number) db.run('INSERT OR IGNORE INTO gh_ignored VALUES(?,?,?)', linkProject(t, p)?.id || p.id, t.gh_repo, t.gh_number);
      db.run('DELETE FROM tasks WHERE id=?', id);
      return { ok: true, trash: kept };
    });
  }
  route('DELETE', '/api/tasks/:id', ({ user }, id) => remove(user, id));
  const creating = new Set();
  route('POST', '/api/tasks/:id/github-issue', async ({ user }, id) => {
    const { t, p } = task(user, id);
    if (!p.gh_repo) fail(400, 'This project is not linked to a repository.');
    if (!p.gh_push) fail(400, 'Sending changes to GitHub is turned off for this project.');
    if (t.gh_number) fail(400, 'This task already has a GitHub issue.');
    if (creating.has(id)) fail(409, 'The issue is already being created.');
    creating.add(id);
    try { await gh.createIssue(p, t); } finally { creating.delete(id); }
    return { ok: true };
  });
  route('POST', '/api/tasks/:id/comments', ({ user, body }, id) => {
    const { t, p } = viewTask(user, id), words = text(body.body, 'Comment', 10000);
    if (p.can === 'view') fail(403, 'You can see this project, but not comment on it.');
    return db.tx(() => {
      const cid = db.insert('INSERT INTO comments(task_id,user_id,body,created) VALUES(?,?,?,?)', id, user.id, words, now());
      tellAboutComment(user, t, p, cid, words);
      return { id: cid };
    });
  });
  route('DELETE', '/api/comments/:id', ({ user }, id) => {
    const c = db.get('SELECT * FROM comments WHERE id=?', id) || fail(404, 'Comment not found.');
    const { t, p } = viewTask(user, c.task_id);
    if (c.user_id !== user.id && p.role !== 'admin') fail(403, 'You can only delete your own comments.');
    return db.tx(() => {
      const kept = trash.keep({ kind: 'comment', table: 'comments', id, teamId: p.team_id, name: c.body, place: t.title, by: user.id });
      db.run('DELETE FROM comments WHERE id=?', id);
      return { ok: true, trash: p.role === 'guest' ? undefined : kept };
    });
  });

  // ---- files ----
  route('POST', '/api/tasks/:id/files', async ({ user, query, req }, id) => {
    task(user, id);
    const name = text((query.get('name') || '').toWellFormed().replace(/[\u0000-\u001f\u007f/\\]/g, '_'), 'File name', 200);
    const tooBig = () => fail(413, `Files can be at most ${MAX_FILE / MB} MB.`);
    if (Number(req.headers['content-length']) > MAX_FILE) tooBig();
    const used = db.get('SELECT COALESCE(SUM(size),0) n FROM (SELECT size FROM files UNION ALL SELECT size FROM trash_files)').n;
    if (used + Number(req.headers['content-length'] || 0) > maxStorage) fail(507, 'The server has run out of space for files. Deleting files forever from the trash makes room.');
    const disk = crypto.randomBytes(16).toString('hex'), tmp = path.join(filesDir, `${disk}.tmp`);
    let size = 0;
    try {
      await pipeline(req, new Transform({
        transform(chunk, _, done) {
          size += chunk.length;
          try { if (size > MAX_FILE) tooBig(); if (used + size > maxStorage) fail(507, 'The server has run out of space for files. Deleting files forever from the trash makes room.'); done(null, chunk); } catch (e) { done(e); }
        },
      }), fs.createWriteStream(tmp, { mode: 0o600 }));
      if (!size) fail(400, 'That file is empty.');
      task(user, id); // it may have been deleted during the upload
      fs.renameSync(tmp, path.join(filesDir, disk));
      return { id: db.insert('INSERT INTO files(task_id,name,size,disk,user_id,created) VALUES(?,?,?,?,?,?)', id, name, size, disk, user.id, now()) };
    } finally { fs.rmSync(tmp, { force: true }); }
  }, false, true);
  const file = (user, id) => {
    const f = db.get('SELECT * FROM files WHERE id=?', id) || fail(404, 'File not found.');
    return viewTask(user, f.task_id).p.role && f;
  };
  route('GET', '/api/files/:id', async ({ user, res }, id) => {
    const f = file(user, id), full = path.join(filesDir, f.disk);
    if (!fs.existsSync(full)) fail(404, 'This file is missing from the server.');
    // Always a download, and only plain image types are named, so an uploaded page can never run here.
    res.writeHead(200, {
      ...HEADERS, 'Content-Type': IMAGES[f.name.split('.').pop().toLowerCase()] || 'application/octet-stream', 'Content-Length': f.size, 'Cache-Control': 'private, no-cache',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
    });
    await pipeline(fs.createReadStream(full), res).catch(() => res.destroy());
    return SENT;
  });
  route('DELETE', '/api/files/:id', ({ user }, id) => {
    const f = file(user, id), { t, p } = task(user, f.task_id);
    return db.tx(() => {
      const kept = trash.keep({ kind: 'file', table: 'files', id, teamId: p.team_id, name: f.name, place: t.title, by: user.id });
      db.run('DELETE FROM files WHERE id=?', id);
      return { ok: true, trash: kept };
    });
  });

  // ---- inbox ----
  const MESSAGE = `SELECT m.id,m.kind,m.from_id,m.to_id,COALESCE(c.body,m.body) body,m.created,m.read,a.name sender,b.name recipient,q.body quoted,
    t.id task_id,t.title task,p.id project_id,p.name project,p.color project_color,p.team_id FROM messages m LEFT JOIN users a ON a.id=m.from_id LEFT JOIN comments c ON c.id=m.comment_id JOIN users b ON b.id=m.to_id
    LEFT JOIN messages q ON q.id=m.reply_to LEFT JOIN tasks t ON t.id=m.task_id LEFT JOIN projects p ON p.id=COALESCE(t.project_id,m.project_id)`;
  // Someone who has left a team keeps the message but not the link to its task.
  const readable = (user, rows) => rows.map((m) => (m.project_id && !roleIn(user, m.team_id) && !db.get('SELECT 1 FROM project_guests WHERE project_id=? AND user_id=?', m.project_id, user.id) ? { ...m, task_id: null, task: null, project_id: null, project: null, body: ['comment', 'mention'].includes(m.kind) ? '' : m.body } : m));
  route('GET', '/api/inbox', ({ user }) => ({
    inbox: readable(user, db.all(`${MESSAGE} WHERE m.to_id=? AND m.to_hidden=0 ORDER BY m.id DESC LIMIT 200`, user.id)),
    sent: readable(user, db.all(`${MESSAGE} WHERE m.from_id=? AND m.kind='message' AND m.from_hidden=0 ORDER BY m.id DESC LIMIT 200`, user.id)),
    people: people(user),
  }));
  // A project's messages are still private: you see only those you sent or received.
  route('GET', '/api/projects/:id/messages', ({ user }, id) => {
    project(user, id);
    return db.all(`${MESSAGE} WHERE p.id=? AND m.kind IN ('message','assigned') AND ((m.to_id=? AND m.to_hidden=0) OR (m.from_id=? AND m.kind='message' AND m.from_hidden=0)) ORDER BY m.id DESC LIMIT 200`, id, user.id, user.id);
  });
  route('POST', '/api/messages', ({ user, body: b }) => {
    const body = text(b.body, 'Message', 10000);
    const reply = b.reply_to ? db.get('SELECT * FROM messages WHERE id=? AND to_id=? AND from_id IS NOT NULL', Number(b.reply_to), user.id) || fail(404, 'The message you are replying to was not found.') : null;
    const to = reply ? reply.from_id : Number(b.to);
    // You can always answer someone who wrote to you.
    const allowed = reply ? db.get('SELECT 1 FROM users WHERE id=? AND disabled=0', to) : people(user).some((x) => x.id === to);
    if (!allowed) fail(400, 'Choose someone from one of your teams.');
    let taskId = null, projectId = null;
    if (reply) ({ task_id: taskId, project_id: projectId } = reply);
    else if (b.task_id || b.project_id) {
      const p = b.task_id ? task(user, Number(b.task_id)).p : project(user, Number(b.project_id));
      if (!roleIn(db.get('SELECT id,is_admin FROM users WHERE id=?', to), p.team_id)) fail(400, 'That person is not in this project\'s team.');
      taskId = b.task_id ? Number(b.task_id) : null; projectId = p.id;
    }
    return { id: post('message', user.id, to, body, taskId, reply ? reply.id : null, projectId) };
  });
  route('POST', '/api/messages/read', ({ user }) => {
    db.run('UPDATE messages SET read=? WHERE to_id=? AND read IS NULL', now(), user.id);
    return { ok: true };
  });
  const message = (user, id) => {
    const m = db.get('SELECT * FROM messages WHERE id=?', id);
    return m && (m.to_id === user.id || m.from_id === user.id) ? m : fail(404, 'Message not found.');
  };
  route('PATCH', '/api/messages/:id', ({ user, body }, id) => {
    if (message(user, id).to_id !== user.id) fail(404, 'Message not found.');
    db.run('UPDATE messages SET read=? WHERE id=?', body.read ? now() : null, id);
    return { ok: true };
  });
  // Each side deletes only their own copy.
  route('DELETE', '/api/messages/:id', ({ user }, id) => {
    const m = message(user, id);
    db.run(`UPDATE messages SET ${m.to_id === user.id ? 'to_hidden' : 'from_hidden'}=1 WHERE id=?`, id);
    return { ok: true };
  });

  const VISIBLE = '(?=1 OR p.team_id IN (SELECT team_id FROM team_members WHERE user_id=?))';
  const withProject = TASK.replace('u.name assignee,', 'u.name assignee, p.name project, p.color project_color, p.team_id,').concat(' JOIN projects p ON p.id=t.project_id');
  const myTasks = (user) => db.all(
    `${withProject} WHERE t.assignee_id=? AND p.archived=0 AND (t.completed IS NULL OR t.completed>?) ORDER BY t.due IS NULL,t.due,t.id`,
    user.id, new Date(Date.now() - 14 * DAY).toISOString());
  route('GET', '/api/mytasks', ({ user }) => myTasks(user));
  route('GET', '/api/dashboard', ({ user, query }) => {
    const today = dateOf(query.get('today')) || now().slice(0, 10);
    const see = [user.is_admin, user.id];
    return {
      mine: myTasks(user),
      projects: db.all(`SELECT p.id,p.name,p.color,COUNT(t.id) total,COALESCE(SUM(t.completed IS NOT NULL),0) done,
        COALESCE(SUM(t.completed IS NULL AND t.due<?),0) overdue FROM projects p LEFT JOIN tasks t ON t.project_id=p.id AND t.parent_id IS NULL
        WHERE p.archived=0 AND ${VISIBLE} GROUP BY p.id ORDER BY overdue DESC, total-done DESC, p.name COLLATE NOCASE`, today, ...see),
      messages: readable(user, db.all(`${MESSAGE} WHERE m.to_id=? AND m.to_hidden=0 AND m.read IS NULL ORDER BY m.id DESC LIMIT 5`, user.id)),
      // What a new person has done so far, for the checklist on Home.
      steps: user.onboarded ? null : {
        project: !!db.get(`SELECT 1 FROM projects p WHERE ${VISIBLE} LIMIT 1`, ...see),
        teammate: people(user).length > 0,
        github: !!db.get(`SELECT 1 FROM github p WHERE ${VISIBLE} LIMIT 1`, ...see),
        task: !!db.get('SELECT 1 FROM tasks WHERE created_by=? LIMIT 1', user.id),
        favorite: !!db.get('SELECT 1 FROM favorites WHERE user_id=? LIMIT 1', user.id),
        message: !!db.get("SELECT 1 FROM messages WHERE from_id=? AND kind='message' LIMIT 1", user.id),
      },
      activity: db.all(`SELECT * FROM (
          SELECT 'completed' what,t.completed at,u.name who,t.id,t.title,t.project_id,p.name project FROM tasks t JOIN projects p ON p.id=t.project_id LEFT JOIN users u ON u.id=t.completed_by WHERE t.completed IS NOT NULL AND p.archived=0 AND ${VISIBLE}
          UNION ALL SELECT 'added',t.created,u.name,t.id,t.title,t.project_id,p.name FROM tasks t JOIN projects p ON p.id=t.project_id LEFT JOIN users u ON u.id=t.created_by WHERE p.archived=0 AND ${VISIBLE}
          UNION ALL SELECT 'commented on',c.created,u.name,t.id,t.title,t.project_id,p.name FROM comments c JOIN tasks t ON t.id=c.task_id JOIN projects p ON p.id=t.project_id LEFT JOIN users u ON u.id=c.user_id WHERE p.archived=0 AND ${VISIBLE}
        ) ORDER BY at DESC LIMIT 10`, ...see, ...see, ...see),
    };
  });
  // Every word must appear somewhere in the item. Messages are searched only among your own.
  route('GET', '/api/search', ({ user, query }) => {
    const words = (query.get('q') || '').trim().slice(0, 100).split(/\s+/).filter(Boolean).slice(0, 8);
    const none = { projects: [], tasks: [], comments: [], articles: [], messages: [], ideas: [], files: [] };
    if (!words.length) return none;
    const max = query.get('all') ? 50 : 5, see = [user.is_admin, user.id], likes = words.map((w) => `%${w.replace(/[\\%_]/g, '\\$&')}%`);
    const has = (...cols) => `(${words.map(() => `${cols.map((c) => `COALESCE(${c},'')`).join("||' '||")} LIKE ? ESCAPE '\\'`).join(' AND ')})`;
    // The part of a long text around the first match.
    const part = (body) => {
      const at = Math.min(...words.map((w) => body.toLowerCase().indexOf(w.toLowerCase())).filter((n) => n >= 0)), from = Number.isFinite(at) ? Math.max(0, at - 60) : 0;
      return `${from ? '…' : ''}${body.slice(from, from + 220)}${body.length > from + 220 ? '…' : ''}`;
    };
    const find = (sql) => db.all(`${sql} LIMIT ${max}`, ...see, ...likes);
    const cut = ({ body, ...row }) => ({ ...row, part: part(body || '') });
    const where = 'p.name project,p.color project_color,p.team_id';
    return {
      projects: find(`SELECT p.id,p.name,p.color,p.archived,p.description body FROM projects p WHERE ${VISIBLE} AND ${has('p.name', 'p.description')} ORDER BY p.archived,p.name COLLATE NOCASE`).map(cut),
      tasks: find(`${withProject} WHERE ${VISIBLE} AND ${has('t.title', 't.notes', "(SELECT group_concat(v.value,' ') FROM field_values v JOIN fields f ON f.id=v.field_id WHERE v.task_id=t.id AND f.project_id=t.project_id AND f.type IN ('text','number'))")} ORDER BY t.completed IS NOT NULL,t.id DESC`),
      comments: find(`SELECT c.id,c.body,c.created,u.name author,t.id task_id,t.title task,t.project_id,${where} FROM comments c JOIN tasks t ON t.id=c.task_id JOIN projects p ON p.id=t.project_id LEFT JOIN users u ON u.id=c.user_id
        WHERE ${VISIBLE} AND ${has('c.body')} ORDER BY c.id DESC`).map(cut),
      articles: find(`SELECT a.id,a.title,a.body,a.updated,g.name team,p.name project,p.color project_color FROM articles a JOIN teams g ON g.id=a.team_id LEFT JOIN projects p ON p.id=a.project_id WHERE ${VISIBLE.replace('p.team_id', 'a.team_id')} AND ${has('a.title', 'a.body')} ORDER BY a.updated DESC`).map(cut),
      messages: readable(user, db.all(`${MESSAGE} WHERE m.kind='message' AND ((m.to_id=? AND m.to_hidden=0) OR (m.from_id=? AND m.from_hidden=0)) AND ${has('m.body', 'a.name', 'b.name')} ORDER BY m.id DESC LIMIT ${max}`, user.id, user.id, ...likes)),
      ideas: find(`SELECT i.id,i.body,i.created,u.name author,i.project_id,${where} FROM ideas i JOIN projects p ON p.id=i.project_id LEFT JOIN users u ON u.id=i.user_id WHERE p.ideas=1 AND ${VISIBLE} AND ${has('i.body')} ORDER BY i.id DESC`).map(cut),
      files: find(`SELECT f.id,f.name,f.created,t.id task_id,t.title task,t.project_id,${where} FROM files f JOIN tasks t ON t.id=f.task_id JOIN projects p ON p.id=t.project_id WHERE ${VISIBLE} AND ${has('f.name')} ORDER BY f.id DESC`),
    };
  });

  // ---- weekly status report ----
  const reportProjects = (user, scope) => {
    const m = /^([tp])(\d{1,12})$/.exec(scope);
    if (scope !== 'all' && !m) fail(400, 'That report does not exist.');
    if (m?.[1] === 'p') return [project(user, Number(m[2]))];
    if (m) team(user, Number(m[2]));
    return db.all(`SELECT p.* FROM projects p WHERE p.archived=0 AND ${VISIBLE} AND (? IS NULL OR p.team_id=?) ORDER BY p.name COLLATE NOCASE`, user.is_admin, user.id, m ? Number(m[2]) : null, m ? Number(m[2]) : null);
  };
  // Weeks run Monday to Sunday in the server's time zone. A past week is shown as it stood when it ended,
  // using the dates tasks have now.
  function report(user, scope, week, today = dayOf(new Date())) {
    const monday = (d) => plusDays(d, -((new Date(`${d}T00:00Z`).getUTCDay() + 6) % 7)), current = monday(today);
    const start = [monday(dateOf(week || '') || today), current].sort()[0], end = plusDays(start, 6), now = start === current;
    const midnight = (d) => { const [y, m, n] = d.split('-').map(Number); return new Date(y, m - 1, n).toISOString(); };
    const from = midnight(start), to = midnight(plusDays(end, 1)), cut = now ? today : plusDays(end, 1);
    const rows = (id, where, order, ...a) => db.all(`SELECT t.id,t.title,t.due,t.completed,t.estimate,x.title parent,u.name assignee,c.name closer FROM tasks t LEFT JOIN tasks x ON x.id=t.parent_id
      LEFT JOIN users u ON u.id=t.assignee_id LEFT JOIN users c ON c.id=t.completed_by WHERE t.project_id=? AND ${where} ORDER BY ${order},t.id`, id, ...a);
    const open = '(t.completed IS NULL OR t.completed>=?)', later = now ? '9999' : to;
    return {
      scope, week: start, end, current: now, upTo: plusDays(end, 7),
      projects: reportProjects(user, scope).map((p) => ({
        id: p.id, name: p.name, color: p.color, team_id: p.team_id,
        ...db.get('SELECT COUNT(*) total,COALESCE(SUM(completed IS NOT NULL),0) done FROM tasks WHERE project_id=? AND parent_id IS NULL', p.id),
        completed: rows(p.id, 't.completed>=? AND t.completed<?', 't.completed', from, to),
        late: rows(p.id, `t.due<? AND ${open}`, 't.due', cut, later),
        next: rows(p.id, `t.due>=? AND t.due<=? AND ${open}`, 't.due', cut, plusDays(end, 7), later),
        status: db.get('SELECT s.status,s.note,s.updated,u.name author FROM statuses s LEFT JOIN users u ON u.id=s.user_id WHERE s.project_id=? AND s.week=?', p.id, start) || null,
      })),
    };
  }
  route('GET', '/api/report', ({ user, query }) => report(user, query.get('scope') || 'all', query.get('week')));
  route('PUT', '/api/projects/:id/status', ({ user, body: b }, id) => {
    project(user, id);
    const week = dateOf(b.week || '');
    if (!week || new Date(`${week}T00:00Z`).getUTCDay() !== 1) fail(400, 'Choose a week.');
    const status = b.status ? oneOf(b.status, ['on', 'risk', 'off'], 'Status') : null, note = text(b.note, 'Summary', 2000, { optional: true });
    if (!status && !note) db.run('DELETE FROM statuses WHERE project_id=? AND week=?', id, week);
    else db.run('INSERT INTO statuses VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET status=excluded.status,note=excluded.note,user_id=excluded.user_id,updated=excluded.updated', id, week, status, note, user.id, now());
    return { ok: true };
  });
  route('PATCH', '/api/people/:id', ({ user, body }, id) => {
    const lead = db.all('SELECT team_id FROM team_members WHERE user_id=?', id).some((t) => roleIn(user, t.team_id) === 'admin');
    if (id !== user.id && !lead) fail(403, 'Only that person or a team admin can change this.');
    db.run('UPDATE users SET week=? WHERE id=?', minutesOf(body.week, 168, 'Weekly hours'), id);
    return { ok: true };
  });

  // ---- trash ----
  // Anyone in the team can bring back tasks and files, which anyone can delete. The rest is for whoever deleted it and team admins.
  const mayRestore = (user, x) => {
    const role = roleIn(user, x.team_id);
    return role === 'admin' || (!!role && (['task', 'file'].includes(x.kind) || (x.kind !== 'project' && x.by_id === user.id)));
  };
  const trashed = (user, id) => {
    const x = db.get('SELECT * FROM trash WHERE id=?', id);
    return x && mayRestore(user, x) ? x : fail(404, 'This is not in the trash any more.');
  };
  route('GET', '/api/trash', ({ user }) => db.all(`SELECT x.id,x.team_id,g.name team,x.kind,x.name,x.place,x.by_id,x.deleted,u.name who FROM trash x JOIN teams g ON g.id=x.team_id LEFT JOIN users u ON u.id=x.by_id ORDER BY x.id DESC`)
    .filter((x) => mayRestore(user, x)).slice(0, 1000)
    .map((x) => ({ ...x, forever: roleIn(user, x.team_id) === 'admin', left: Math.max(0, Math.ceil(TRASH_DAYS - (Date.now() - Date.parse(x.deleted)) / DAY)) })));
  route('POST', '/api/trash/:id/restore', ({ user }, id) => {
    const x = trashed(user, id);
    try {
      return db.tx(() => {
        const row = db.as({ quiet: true }, () => trash.restore(x));
        if (x.kind === 'task' && row.gh_number) {
          // Let sync update it again, starting with what changed on GitHub while it was gone.
          const home = db.get('SELECT id FROM projects WHERE id=?', row.gh_home)?.id || row.project_id;
          db.run('DELETE FROM gh_ignored WHERE project_id=? AND repo=? AND number=?', home, row.gh_repo, row.gh_number);
          db.run('UPDATE projects SET gh_synced=MIN(gh_synced,?) WHERE id=?', new Date(Date.parse(x.deleted) - 3600000).toISOString(), home);
        }
        const taskId = x.kind === 'task' ? x.item_id : row.task_id || null;
        return { ok: true, kind: x.kind, id: x.item_id, task_id: taskId, project_id: x.kind === 'project' ? x.item_id : taskId ? db.get('SELECT project_id FROM tasks WHERE id=?', taskId)?.project_id : row.project_id };
      });
    } catch (e) { if (e instanceof TrashError) fail(409, e.message); throw e; }
  });
  route('DELETE', '/api/trash/:id', ({ user }, id) => {
    if (roleIn(user, trashed(user, id).team_id) !== 'admin') fail(403, 'Only a team admin can delete something for good.');
    db.run('DELETE FROM trash WHERE id=?', id);
    sweepFiles();
    return { ok: true };
  });

  // ---- completed tasks ----
  const DONE = withProject.replace('u.name assignee,', 'u.name assignee, (SELECT c.name FROM users c WHERE c.id=t.completed_by) closer,');
  route('GET', '/api/completed', ({ user }) => db.all(`${DONE} WHERE t.completed IS NOT NULL AND (t.assignee_id=? OR t.completed_by=?) AND ${VISIBLE} ORDER BY t.completed DESC LIMIT 500`, user.id, user.id, user.is_admin, user.id));
  route('GET', '/api/projects/:id/completed', ({ user }, id) => {
    project(user, id);
    return db.all(`${DONE} WHERE t.completed IS NOT NULL AND t.project_id=? ORDER BY t.completed DESC LIMIT 500`, id);
  });

  // ---- people ----
  route('GET', '/api/people', ({ user }) => db.all(`${withProject} WHERE t.completed IS NULL AND p.archived=0 AND ${VISIBLE} ORDER BY t.due IS NULL,t.due,t.id`, user.is_admin, user.id));

  // ---- knowledge base ----
  const ARTICLE = `SELECT a.id,a.team_id,a.project_id,a.title,a.version,a.created,a.updated,a.created_by,c.name author,e.name editor,g.name team,p.name project,p.color project_color
    FROM articles a JOIN teams g ON g.id=a.team_id LEFT JOIN projects p ON p.id=a.project_id LEFT JOIN users c ON c.id=a.created_by LEFT JOIN users e ON e.id=a.updated_by`;
  const listed = ARTICLE.replace('a.title,', 'a.title,substr(a.body,1,220) snippet,');
  const SEEN = VISIBLE.replace('p.team_id', 'a.team_id');
  route('GET', '/api/articles', ({ user, query }) => {
    const like = `%${(query.get('q') || '').trim().slice(0, 100).replace(/[\\%_]/g, '\\$&')}%`;
    return db.all(`${listed} WHERE ${SEEN} AND (a.title LIKE ? ESCAPE '\\' OR a.body LIKE ? ESCAPE '\\') ORDER BY a.updated DESC LIMIT 500`, user.is_admin, user.id, like, like);
  });
  route('GET', '/api/projects/:id/articles', ({ user }, id) => {
    project(user, id);
    return db.all(`${listed} WHERE a.project_id=? ORDER BY a.updated DESC`, id);
  });
  const article = (user, id) => {
    const a = db.get(`${ARTICLE.replace('a.title,', 'a.title,a.body,')} WHERE a.id=?`, id);
    const role = a && roleIn(user, a.team_id);
    return role ? { ...a, canDelete: role === 'admin' || a.created_by === user.id } : fail(404, 'Article not found.');
  };
  const articleFields = (teamId, b) => {
    const projectId = b.project_id ? Number(b.project_id) : null;
    if (projectId && !db.get('SELECT 1 FROM projects WHERE id=? AND team_id=?', projectId, teamId)) fail(400, 'That project is not in this team.');
    return [projectId, text(b.title, 'Title', 200), text(b.body, 'Article text', 100000)];
  };
  route('GET', '/api/articles/:id', ({ user }, id) => article(user, id));
  route('POST', '/api/teams/:id/articles', ({ user, body }, id) => {
    team(user, id);
    const t = now();
    return { id: db.insert('INSERT INTO articles(team_id,project_id,title,body,created_by,created,updated_by,updated) VALUES(?,?,?,?,?,?,?,?)', id, ...articleFields(id, body), user.id, t, user.id, t) };
  });
  route('PATCH', '/api/articles/:id', ({ user, body }, id) => {
    const a = article(user, id), fields = articleFields(a.team_id, body);
    // Saving over an edit you have not seen would silently lose it.
    const saved = db.run('UPDATE articles SET project_id=?,title=?,body=?,updated_by=?,updated=?,version=version+1 WHERE id=? AND version=?', ...fields, user.id, now(), id, Number(body.version) || 0);
    if (!saved.changes) fail(409, `${a.editor || 'Someone'} changed this article while you were editing. Copy your text, then open the article again.`);
    return { ok: true };
  });
  route('DELETE', '/api/articles/:id', ({ user }, id) => {
    const a = article(user, id);
    if (!a.canDelete) fail(403, 'Only the author or a team admin can delete an article.');
    return db.tx(() => {
      const kept = trash.keep({ kind: 'article', table: 'articles', id, teamId: a.team_id, name: a.title, place: a.project, by: user.id });
      db.run('DELETE FROM articles WHERE id=?', id);
      return { ok: true, trash: kept };
    });
  });

  // ---- site admin ----
  route('GET', '/api/admin/users', ({ user }) => {
    siteAdmin(user);
    const users = db.all('SELECT id,email,name,is_admin,disabled,created FROM users ORDER BY name COLLATE NOCASE');
    for (const u of users) u.teams = db.all('SELECT t.name,m.role FROM team_members m JOIN teams t ON t.id=m.team_id WHERE m.user_id=? ORDER BY t.name', u.id);
    return users;
  });
  route('GET', '/api/admin/backup', ({ user }) => { siteAdmin(user); return { at: offsiteAt() }; });
  route('PATCH', '/api/admin/users/:id', ({ user, body: b }, id) => {
    siteAdmin(user);
    if (id === user.id) fail(400, 'You cannot change your own admin access.');
    if (!db.get('SELECT 1 FROM users WHERE id=?', id)) fail(404, 'User not found.');
    if ('is_admin' in b) db.run('UPDATE users SET is_admin=? WHERE id=?', b.is_admin ? 1 : 0, id);
    if ('disabled' in b) {
      db.run('UPDATE users SET disabled=? WHERE id=?', b.disabled ? 1 : 0, id);
      if (b.disabled) db.run('DELETE FROM sessions WHERE user_id=?', id);
    }
    return { ok: true };
  });
  route('POST', '/api/admin/users/:id/reset', ({ user }, id) => {
    siteAdmin(user);
    if (!db.get('SELECT 1 FROM users WHERE id=?', id)) fail(404, 'User not found.');
    db.run("DELETE FROM links WHERE kind='reset' AND user_id=?", id);
    return makeLink('reset', user.id, 1, { userId: id });
  });

  const extras = addExtras({ db, gh, route, trash, rules, fail, text, emailOf, oneOf, minutesOf, dateOf, now, newToken, dayOf, plusDays, DAY, PRIORITIES, throttle, missed,
    roleIn, project, task, view, siteAdmin, assigneeOf, sectionOf, labelsOf, makeLink, post, change, place, remove, finish, notPushed, pushDone, nextPos, fieldsOf, fieldValues, mentions, namesIn, guestsOf, canSee, readable, VISIBLE, TASK, NEED, MESSAGE });

  // ---- http ----
  const STATIC = {
    '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/quick.js': ['quick.js', 'text/javascript; charset=utf-8'], '/more.js': ['more.js', 'text/javascript; charset=utf-8'], '/help.js': ['help.js', 'text/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'], '/icon.svg': ['icon.svg', 'image/svg+xml'],
  };
  const HEADERS = {
    'Content-Security-Policy': "default-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  };
  async function readBody(req, max = 1e6) {
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > max) fail(413, 'That is too much data for one request.'); chunks.push(c); }
    if (!size) return {};
    let b;
    try { b = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail(400, 'The request was not valid.'); }
    if (!b || typeof b !== 'object' || Array.isArray(b)) fail(400, 'The request was not valid.');
    return b;
  }
  // Forwarding headers count only when they come from our own web server;
  // anyone else could use them to dodge the sign-in limit.
  function origin(req) {
    const peer = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (!trustedProxies.includes(peer)) return { ip: peer, https: false };
    const last = (req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    return { ip: last || peer, https: req.headers['x-forwarded-proto'] === 'https' };
  }
  async function api(req, res, url) {
    const write = req.method !== 'GET';
    // Both types make a browser ask permission first when the request comes from another site.
    const type = /^application\/(json|octet-stream)\b/.exec(req.headers['content-type'] || '')?.[1];
    if (write) {
      if (!type) fail(415, 'Requests must be JSON.');
      const { origin: from, host } = req.headers;
      if (from && from.replace(/^https?:\/\//, '') !== host) fail(403, 'Request blocked: it came from another site.');
    }
    let allowed = false;
    for (const r of routes) {
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      if (r.method !== req.method) { allowed = true; continue; }
      const cookie = /(?:^|;\s*)tt_session=([\w-]+)/.exec(req.headers.cookie || '');
      const session = cookie && sha(cookie[1]);
      const user = session && db.get('SELECT u.id,u.email,u.name,u.is_admin,u.toured,u.onboarded,u.mail_now,u.mail_daily FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires>? AND u.disabled=0', session, Date.now());
      if (!user && !r.open) fail(401, 'Please sign in.');
      if (write && r.raw !== (type === 'octet-stream')) fail(415, 'Requests must be JSON.');
      const ctx = { req, res, user: user || null, session, ...origin(req), query: url.searchParams, body: write && !r.raw ? await readBody(req, /\/import$/.test(url.pathname) ? 12e6 : 1e6) : {} };
      return db.as({ user: user?.id }, () => r.handler(ctx, ...m.slice(1).map(Number)));
    }
    fail(allowed ? 405 : 404, 'Not found.');
  }
  const server = http.createServer(async (req, res) => {
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, { ...HEADERS, 'Content-Type': type, 'Cache-Control': type === 'application/json' ? 'no-store' : 'no-cache' });
      res.end(body);
    };
    try {
      const url = new URL(req.url, 'http://x');
      if (url.pathname.startsWith('/api/')) {
        const out = await api(req, res, url);
        return out === SENT ? undefined : send(200, JSON.stringify(out));
      }
      const feed = /^\/calendar\/([\w-]{20,60})\.ics$/.exec(url.pathname);
      if (feed && req.method === 'GET') {
        const body = extras.calendar(feed[1], url.searchParams.get('all') === '1', `${origin(req).https ? 'https' : 'http'}://${req.headers.host}`, origin(req).ip);
        return body ? send(200, body, 'text/calendar; charset=utf-8') : send(404, 'Not found', 'text/plain');
      }
      const file = STATIC[url.pathname];
      if (!file || !['GET', 'HEAD'].includes(req.method)) return send(404, 'Not found', 'text/plain');
      send(200, fs.readFileSync(path.join(__dirname, 'public', file[0])), file[1]);
    } catch (e) {
      if (res.headersSent || res.destroyed) return res.destroy();
      // A refused upload is read to its end by Node; hanging up early would reach the browser as a proxy error.
      if (e instanceof HttpError) return send(e.status, JSON.stringify({ error: e.message }));
      if (e instanceof GitHubError) return send(502, JSON.stringify({ error: e.message }));
      console.error(e);
      send(500, JSON.stringify({ error: 'Something went wrong on the server.' }));
    }
  });
  server.on('close', () => db.close());
  return { server, db, gh, setupFile, needsSetup, sweepFiles, purgeTrash: trash.purge, remind, sendMail: extras.sendMail, pruneAttempts: () => { for (const [k, a] of attempts) if (a.until < Date.now()) attempts.delete(k); } };
}

if (require.main === module) {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
  const host = process.env.HOST || '127.0.0.1', port = Number(process.env.PORT || 3400);
  const app = createApp({ dataDir, trustedProxies: (process.env.TRUSTED_PROXIES || '').split(',').filter(Boolean) });
  app.server.listen(port, host, () => {
    console.log(`TaskTracker listening on http://${host}:${port}`);
    if (app.needsSetup()) console.log(`First run: the setup code is in ${app.setupFile}`);
  });
  const backup = () => { try { app.db.backup(); } catch (e) { console.error('backup failed:', e.message); } };
  backup();
  const remind = () => { try { app.remind(); } catch (e) { console.error('reminders failed:', e.message); } };
  remind();
  setInterval(remind, 600000);
  setInterval(() => app.sendMail().catch((e) => console.error('email failed:', e.message)), 60000);
  setInterval(() => { backup(); app.pruneAttempts(); app.purgeTrash(); app.sweepFiles(); }, 3600000);
  setInterval(() => app.gh.syncAll(), Number(process.env.SYNC_MINUTES || 5) * 60000);
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { app.server.close(() => process.exit(0)); app.server.closeAllConnections(); });
}
module.exports = { createApp, nextDue };
