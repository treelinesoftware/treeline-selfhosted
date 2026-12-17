'use strict';
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, pass TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
  hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS teams(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS team_members(
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('admin','member')), PRIMARY KEY(team_id,user_id));
-- Single-use links: team invites and password resets. Only the hash is stored.
CREATE TABLE IF NOT EXISTS links(
  id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('invite','reset')),
  team_id INTEGER REFERENCES teams(id) ON DELETE CASCADE, email TEXT, role TEXT,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  created_by INTEGER REFERENCES users(id), created TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS github(
  team_id INTEGER PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  token_enc TEXT NOT NULL, login TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS projects(
  id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL, color TEXT NOT NULL DEFAULT 'green', description TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0, gh_repo TEXT, gh_push INTEGER NOT NULL DEFAULT 0,
  gh_synced TEXT, gh_error TEXT, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sections(
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL, pos INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tasks(
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  section_id INTEGER REFERENCES sections(id), parent_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
  title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '',
  assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL, due TEXT,
  priority TEXT, completed TEXT, pos INTEGER NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL, created TEXT NOT NULL,
  gh_repo TEXT, gh_number INTEGER, gh_url TEXT, gh_updated TEXT,
  gh_pr INTEGER NOT NULL DEFAULT 0, gh_labels TEXT NOT NULL DEFAULT '[]',
  UNIQUE(project_id, gh_repo, gh_number));
CREATE INDEX IF NOT EXISTS tasks_assignee ON tasks(assignee_id);
CREATE INDEX IF NOT EXISTS tasks_parent ON tasks(parent_id);
-- Issues whose task was deleted here, so sync does not bring them back.
CREATE TABLE IF NOT EXISTS gh_ignored(
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  repo TEXT NOT NULL, number INTEGER NOT NULL, PRIMARY KEY(project_id,repo,number));
CREATE TABLE IF NOT EXISTS comments(
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, body TEXT NOT NULL, created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS comments_task ON comments(task_id);
-- Inbox. kind 'message' is a note between people. The rest are notices: 'assigned', 'comment', 'mention',
-- 'due' and 'overdue' (body is the due date), 'ready' (nothing is holding the task up any more),
-- 'rule' (body is the rule in words), 'request' (from a request form), 'report' (body is the week's Monday) and 'backup'. Notices the app sends by itself have no from_id.
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
  from_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  to_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  reply_to INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  body TEXT NOT NULL, created TEXT NOT NULL, read TEXT,
  to_hidden INTEGER NOT NULL DEFAULT 0, from_hidden INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS messages_to ON messages(to_id, read);
CREATE INDEX IF NOT EXISTS messages_from ON messages(from_id);
CREATE INDEX IF NOT EXISTS messages_task ON messages(task_id);
CREATE INDEX IF NOT EXISTS messages_reply ON messages(reply_to);
CREATE TABLE IF NOT EXISTS files(
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  name TEXT NOT NULL, size INTEGER NOT NULL, disk TEXT NOT NULL UNIQUE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS files_task ON files(task_id);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS favorites(
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, PRIMARY KEY(user_id,project_id));
-- Knowledge base. An article belongs to a team and can also belong to one of its projects.
CREATE TABLE IF NOT EXISTS articles(
  id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  title TEXT NOT NULL, body TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL, created TEXT NOT NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL, updated TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS articles_team ON articles(team_id);
CREATE INDEX IF NOT EXISTS articles_project ON articles(project_id);
-- Pull requests and commits that mention an issue number. One row per mention.
CREATE TABLE IF NOT EXISTS gh_links(
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  repo TEXT NOT NULL, number INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL,
  title TEXT NOT NULL, url TEXT NOT NULL, state TEXT, author TEXT, at TEXT NOT NULL,
  PRIMARY KEY(project_id,repo,number,kind,ref));
-- What someone wrote about a project for one week's status report. week is its Monday.
CREATE TABLE IF NOT EXISTS statuses(
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, week TEXT NOT NULL,
  status TEXT, note TEXT NOT NULL, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, updated TEXT NOT NULL, PRIMARY KEY(project_id,week));
-- task_id cannot start until needs_id is done.
CREATE TABLE IF NOT EXISTS needs(
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  needs_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, PRIMARY KEY(task_id,needs_id));
CREATE INDEX IF NOT EXISTS needs_other ON needs(needs_id);
-- Extra details a project keeps about its tasks. type is text, number, date, choice or check. options is a JSON list
-- of { id, name } for a choice, and its values are those ids. A task that moves away keeps its old values out of sight.
CREATE TABLE IF NOT EXISTS fields(
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL, type TEXT NOT NULL, options TEXT NOT NULL DEFAULT '[]', shown INTEGER NOT NULL DEFAULT 1, pos INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS fields_project ON fields(project_id);
CREATE TABLE IF NOT EXISTS field_values(
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  field_id INTEGER NOT NULL REFERENCES fields(id) ON DELETE CASCADE, value TEXT NOT NULL, PRIMARY KEY(task_id,field_id));
CREATE INDEX IF NOT EXISTS field_values_field ON field_values(field_id);
-- Automatic rules. cause and effects are JSON, see rules.js.
CREATE TABLE IF NOT EXISTS rules(
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  active INTEGER NOT NULL DEFAULT 1, cause TEXT NOT NULL, effects TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL, created TEXT NOT NULL,
  runs INTEGER NOT NULL DEFAULT 0, last_run TEXT);
CREATE INDEX IF NOT EXISTS rules_project ON rules(project_id);
-- Who changed what on a task. Filled in by the triggers below. how is null for a person, else 'rule', 'github' or 'form'.
CREATE TABLE IF NOT EXISTS history(
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, how TEXT, at TEXT NOT NULL, what TEXT NOT NULL, old TEXT, new TEXT);
CREATE INDEX IF NOT EXISTS history_task ON history(task_id);
-- Time spent on tasks, and the one timer each person can have running.
CREATE TABLE IF NOT EXISTS time_entries(
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL, minutes INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS time_task ON time_entries(task_id);
CREATE INDEX IF NOT EXISTS time_user ON time_entries(user_id,day);
CREATE TABLE IF NOT EXISTS timers(
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, started TEXT NOT NULL);
-- Someone's own login for the TimeTracker app, encrypted.
CREATE TABLE IF NOT EXISTS timetracker(
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, login TEXT NOT NULL, pass_enc TEXT NOT NULL);
-- People from outside the team who can see one project. can is 'view' or 'comment'.
CREATE TABLE IF NOT EXISTS project_guests(
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, can TEXT NOT NULL, PRIMARY KEY(project_id,user_id));
CREATE INDEX IF NOT EXISTS project_guests_user ON project_guests(user_id);
-- A project's public request form. token is in its link. section_id, label and tell_id are where a request goes.
CREATE TABLE IF NOT EXISTS forms(
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, token TEXT NOT NULL UNIQUE, active INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL, intro TEXT NOT NULL, section_id INTEGER REFERENCES sections(id) ON DELETE SET NULL, label TEXT,
  tell_id INTEGER REFERENCES users(id) ON DELETE SET NULL);
-- Deleted items, kept for 30 days. data is JSON, see trash.js. trash_files lists the attachments to hold on to.
CREATE TABLE IF NOT EXISTS trash(
  id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, item_id INTEGER NOT NULL, name TEXT NOT NULL, place TEXT NOT NULL,
  by_id INTEGER REFERENCES users(id) ON DELETE SET NULL, deleted TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS trash_team ON trash(team_id);
CREATE TABLE IF NOT EXISTS trash_files(
  trash_id INTEGER NOT NULL REFERENCES trash(id) ON DELETE CASCADE, disk TEXT NOT NULL, size INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS trash_files_trash ON trash_files(trash_id);
-- Projects a team saved to start others from. data is JSON in the same shape as templates.js.
CREATE TABLE IF NOT EXISTS templates(
  id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL, data TEXT NOT NULL, created_by INTEGER REFERENCES users(id) ON DELETE SET NULL, created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS templates_team ON templates(team_id);
-- Each person's saved filters. query is JSON.
CREATE TABLE IF NOT EXISTS filters(
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE, query TEXT NOT NULL, UNIQUE(user_id,name));
-- Brainstorming: ideas anyone in the team can add to a project, and votes for them.
CREATE TABLE IF NOT EXISTS ideas(
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, body TEXT NOT NULL, created TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL);
CREATE INDEX IF NOT EXISTS ideas_project ON ideas(project_id);
CREATE INDEX IF NOT EXISTS ideas_task ON ideas(task_id);
CREATE TABLE IF NOT EXISTS idea_votes(
  idea_id INTEGER NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY(idea_id,user_id));
`;

// Columns added after the first release, with a statement to run once when they are added.
const COLUMNS = [
  ['tasks', 'start', 'TEXT'],
  // The project whose repository link keeps this task in sync, when it was moved out of that project.
  ['tasks', 'gh_home', 'INTEGER'],
  ['tasks', 'completed_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL'],
  ['messages', 'project_id', 'INTEGER REFERENCES projects(id) ON DELETE SET NULL'],
  // The comment a notice is about. Deleting the comment takes its notices with it.
  ['messages', 'comment_id', 'INTEGER REFERENCES comments(id) ON DELETE CASCADE', 'CREATE INDEX messages_comment ON messages(comment_id)'],
  // How often a task repeats, the day of the month it aims for, and the task that followed when it was completed.
  ['tasks', 'repeat', 'TEXT'],
  ['tasks', 'repeat_day', 'INTEGER'],
  ['tasks', 'repeat_next', 'INTEGER REFERENCES tasks(id) ON DELETE SET NULL', 'CREATE INDEX tasks_repeat ON tasks(repeat_next)'],
  // Labels people add, as a JSON list of names. Labels from GitHub stay in gh_labels.
  ['tasks', 'labels', "TEXT NOT NULL DEFAULT '[]'"],
  // Estimated minutes of work, and the minutes a person works in a week.
  ['tasks', 'estimate', 'INTEGER'],
  ['users', 'week', 'INTEGER NOT NULL DEFAULT 2400'],
  // The repository whose earlier pull requests and commits have been read, and why commits cannot be read.
  ['projects', 'gh_linked', 'TEXT'],
  ['projects', 'gh_code_error', 'TEXT'],
  // Whether the project shows the brainstorming panel.
  ['projects', 'ideas', 'INTEGER NOT NULL DEFAULT 0'],
  // When someone saw the tour and finished the Home checklist. People who were here already skip both.
  ['users', 'toured', 'TEXT', 'UPDATE users SET toured=created'],
  ['users', 'onboarded', 'TEXT', 'UPDATE users SET onboarded=created'],
  // A guest invite is for one project.
  ['links', 'project_id', 'INTEGER REFERENCES projects(id) ON DELETE CASCADE'],
  // When a notice was emailed, or why it was not. Empty means it may still be sent.
  ['messages', 'mailed', 'TEXT', "UPDATE messages SET mailed='before'"],
  ['users', 'mail_now', 'INTEGER NOT NULL DEFAULT 1'],
  ['users', 'mail_daily', 'INTEGER NOT NULL DEFAULT 1'],
  ['users', 'mail_day', 'TEXT'],
  // The secret part of someone's calendar address.
  ['users', 'feed', 'TEXT'],
];

// Task history is written by triggers, so no change can be missed. They are temporary, which means they exist only in
// this app's own connection: other programs can still open the file. who() is the person behind the current request.
function watch(sql, who) {
  sql.function('actor', () => who()?.user ?? null);
  sql.function('actor_how', () => who()?.how ?? null);
  sql.function('watching', () => (who()?.quiet ? 0 : 1));
  const add = (name, when, what, from, to, id = 'NEW.task_id') => sql.exec(`CREATE TEMP TRIGGER ${name} AFTER ${when} AND watching() BEGIN
    INSERT INTO history(task_id,user_id,how,at,what,old,new) SELECT id,actor(),actor_how(),strftime('%Y-%m-%dT%H:%M:%fZ','now'),${what},${from},${to} FROM tasks WHERE id=${id}; END`);
  const name = (table, col) => [`(SELECT name FROM ${table} WHERE id=OLD.${col})`, `(SELECT name FROM ${table} WHERE id=NEW.${col})`];
  const cols = { title: null, notes: ['NULL', 'NULL'], priority: null, labels: null, estimate: null, start: null, due: null, repeat: null, assignee_id: name('users', 'assignee_id'), project_id: name('projects', 'project_id') };
  for (const [c, v] of Object.entries(cols)) add(`h_${c}`, `UPDATE OF ${c} ON tasks WHEN OLD.${c} IS NOT NEW.${c}`, `'${c}'`, ...(v || [`OLD.${c}`, `NEW.${c}`]), 'NEW.id');
  add('h_section', 'UPDATE OF section_id ON tasks WHEN OLD.section_id IS NOT NEW.section_id AND OLD.project_id=NEW.project_id', "'section'", ...name('sections', 'section_id'), 'NEW.id');
  add('h_done', 'UPDATE OF completed ON tasks WHEN (OLD.completed IS NULL)<>(NEW.completed IS NULL)', "CASE WHEN NEW.completed IS NULL THEN 'reopened' ELSE 'completed' END", 'NULL', 'NULL', 'NEW.id');
  // A custom field: its name is kept in what, after a colon.
  const text = (row) => `(SELECT CASE f.type WHEN 'choice' THEN (SELECT json_extract(o.value,'$.name') FROM json_each(f.options) o WHERE json_extract(o.value,'$.id')=${row}.value) WHEN 'check' THEN 'Yes' ELSE ${row}.value END FROM fields f WHERE f.id=${row}.field_id)`;
  const label = (row) => `'field:'||(SELECT name FROM fields WHERE id=${row}.field_id)`;
  add('h_f1', 'INSERT ON field_values WHEN 1', label('NEW'), 'NULL', text('NEW'));
  add('h_f2', 'UPDATE ON field_values WHEN OLD.value<>NEW.value', label('NEW'), text('OLD'), text('NEW'));
  add('h_f3', 'DELETE ON field_values WHEN EXISTS(SELECT 1 FROM fields WHERE id=OLD.field_id)', label('OLD'), text('OLD'), 'NULL', 'OLD.task_id');
}

// The first inbox allowed only two kinds of message and required a sender. SQLite cannot relax
// that in place, so copy the table into one without those rules.
function relaxMessages(sql) {
  const { sql: old } = sql.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='messages'").get();
  if (!old.includes('CHECK(kind IN')) return;
  const next = old.replace(/^CREATE TABLE "?messages"?/, 'CREATE TABLE messages_new').replace(/ CHECK\(kind IN \([^)]*\)\)/, '').replace('from_id INTEGER NOT NULL', 'from_id INTEGER');
  const indexes = sql.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='messages' AND sql IS NOT NULL").all().map((r) => r.sql);
  sql.exec('PRAGMA foreign_keys=OFF; BEGIN');
  try {
    sql.exec(`${next}; INSERT INTO messages_new SELECT * FROM messages; DROP TABLE messages; ALTER TABLE messages_new RENAME TO messages; ${indexes.join(';')}`);
    if (sql.prepare('PRAGMA foreign_key_check').get()) throw new Error('The inbox upgrade left broken references.');
    sql.exec('COMMIT');
  } catch (e) { sql.exec('ROLLBACK'); throw e; }
  sql.exec('PRAGMA foreign_keys=ON');
}

function open(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const sql = new DatabaseSync(path.join(dataDir, 'tasktracker.db'));
  sql.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
  sql.exec(SCHEMA);
  for (const [table, name, type, then = ''] of COLUMNS) {
    if (!sql.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(name)) sql.exec(`BEGIN; ALTER TABLE ${table} ADD COLUMN ${name} ${type}; ${then}; COMMIT`);
  }
  relaxMessages(sql);
  const actor = new AsyncLocalStorage();
  watch(sql, () => actor.getStore());

  const keyFile = path.join(dataDir, 'secret.key');
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32), { mode: 0o600 });
  const key = fs.readFileSync(keyFile);

  const cache = new Map();
  const prep = (q) => cache.get(q) || (cache.set(q, sql.prepare(q)), cache.get(q));

  return {
    get: (q, ...a) => prep(q).get(...a),
    all: (q, ...a) => prep(q).all(...a),
    run: (q, ...a) => prep(q).run(...a),
    insert: (q, ...a) => Number(prep(q).run(...a).lastInsertRowid),
    // Names who is behind the changes fn makes: { user, how }, or { quiet: true } to keep them out of the history.
    as: (who, fn) => actor.run(who, fn),
    // fn must be synchronous.
    tx(fn) {
      sql.exec('BEGIN IMMEDIATE');
      try { const r = fn(); sql.exec('COMMIT'); return r; }
      catch (e) { sql.exec('ROLLBACK'); throw e; }
    },
    encrypt(text) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
    },
    decrypt(text) {
      const b = Buffer.from(text, 'base64');
      const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    },
    // One consistent copy per day, newest seven kept.
    backup() {
      const dir = path.join(dataDir, 'backups');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, `tasktracker-${new Date().toISOString().slice(0, 10)}.db`);
      if (!fs.existsSync(file)) sql.prepare('VACUUM INTO ?').run(file);
      const old = fs.readdirSync(dir).filter((f) => /^tasktracker-.*\.db$/.test(f)).sort().slice(0, -7);
      for (const f of old) fs.unlinkSync(path.join(dir, f));
    },
    close: () => sql.close(),
  };
}
module.exports = { open };
