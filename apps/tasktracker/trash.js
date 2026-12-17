'use strict';
// Deleted items are really deleted, after their rows have been saved here as JSON. Every other query
// can then ignore the trash. Ids are never reused (AUTOINCREMENT), so a restored row gets its old id back.
// Which rows go along with an item, and which only lose their link to it, is read from the foreign keys.
const DAYS = 30;

class TrashError extends Error {}

function create(db) {
  const tables = db.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('trash','trash_files','timers')").map((t) => t.name);
  const info = {}, children = {};
  for (const t of tables) {
    const cols = db.all(`SELECT name,pk FROM pragma_table_info('${t}')`);
    info[t] = { cols: new Set(cols.map((c) => c.name)), key: cols.filter((c) => c.pk).map((c) => c.name), links: db.all(`SELECT "from" col,"table" parent,on_delete rule FROM pragma_foreign_key_list('${t}')`) };
    for (const l of info[t].links) (children[l.parent] ||= []).push({ table: t, col: l.col, rule: l.rule });
  }
  const keyOf = (t, row) => info[t].key.map((k) => row[k]);

  function capture(table, id) {
    const rows = [], links = [], seen = new Set();
    const visit = (t, row) => {
      const key = JSON.stringify([t, ...keyOf(t, row)]);
      if (seen.has(key)) return;
      seen.add(key); rows.push([t, { ...row }]);
      if (!info[t].cols.has('id')) return;
      for (const c of children[t] || []) {
        if (c.rule === 'CASCADE') for (const r of db.all(`SELECT * FROM ${c.table} WHERE ${c.col}=?`, row.id)) visit(c.table, r);
        else if (c.rule === 'SET NULL' && info[c.table].cols.has('id')) for (const r of db.all(`SELECT id FROM ${c.table} WHERE ${c.col}=?`, row.id)) links.push([c.table, r.id, c.col, row.id]);
      }
    };
    visit(table, db.get(`SELECT * FROM ${table} WHERE id=?`, id));
    return { rows, links };
  }

  // Call inside a transaction, just before deleting the item.
  function keep({ kind, table, id, teamId, name, place, by }) {
    const data = capture(table, id);
    const trash = db.insert('INSERT INTO trash(team_id,kind,item_id,name,place,by_id,deleted,data) VALUES(?,?,?,?,?,?,?,?)', teamId, kind, id, name.slice(0, 200), place || '', by, new Date().toISOString(), JSON.stringify(data));
    for (const [t, row] of data.rows) if (t === 'files') db.run('INSERT INTO trash_files VALUES(?,?,?)', trash, row.disk, row.size);
    return trash;
  }

  // Call inside a transaction. Other things may have changed since, so every link is checked again.
  function restore(item) {
    const { rows: saved, links } = JSON.parse(item.data), root = saved[0];
    let rows = saved.filter(([t]) => info[t]);
    const exists = (t, id) => !!db.get(`SELECT 1 FROM ${t} WHERE id=?`, id);
    if (root[0] === 'tasks' && root[1].parent_id) {
      // The task it belongs to may have moved to another project.
      const parent = db.get('SELECT project_id FROM tasks WHERE id=?', root[1].parent_id);
      if (parent) root[1].project_id = parent.project_id;
    }
    for (let again = true; again;) {
      const coming = new Set(rows.map(([t, r]) => `${t} ${r.id}`));
      const kept = rows.filter(([t, r]) => info[t].links.every((l) => {
        if (r[l.col] === null || r[l.col] === undefined || coming.has(`${l.parent} ${r[l.col]}`) || exists(l.parent, r[l.col])) return true;
        if (l.rule !== 'CASCADE') { r[l.col] = null; return true; }
        if (r === root[1]) missing(item, l.parent, r[l.col]);
        return false;
      }));
      again = kept.length < rows.length; rows = kept;
    }
    db.run('PRAGMA defer_foreign_keys=ON');
    for (const [t, r] of rows) {
      const cols = Object.keys(r).filter((c) => info[t].cols.has(c));
      if (t === 'tasks' && r.gh_number && db.get('SELECT 1 FROM tasks WHERE project_id=? AND gh_repo=? AND gh_number=?', r.project_id, r.gh_repo, r.gh_number)) throw new TrashError(`“${r.title}” is already back from GitHub as another task.`);
      db.run(`INSERT ${info[t].cols.has('id') ? '' : 'OR IGNORE '}INTO ${t}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`, ...cols.map((c) => r[c]));
    }
    // Put back links from things that stayed, unless they point somewhere else by now.
    for (const [t, id, col, to] of links) if (info[t]?.cols.has(col)) db.run(`UPDATE ${t} SET ${col}=? WHERE id=? AND ${col} IS NULL`, to, id);
    for (const [t, r] of rows) {
      if (t === 'tasks') {
        if (!r.parent_id) db.run('UPDATE tasks SET section_id=(SELECT id FROM sections WHERE project_id=tasks.project_id ORDER BY pos,id LIMIT 1) WHERE id=? AND section_id IS NULL', r.id);
        db.run('UPDATE tasks SET assignee_id=NULL WHERE id=? AND assignee_id NOT IN (SELECT user_id FROM team_members WHERE team_id=?)', r.id, item.team_id);
      }
      // Tasks linked up in the meantime could now wait on each other in a circle.
      if (t === 'needs' && db.get('WITH RECURSIVE up(id) AS (SELECT needs_id FROM needs WHERE task_id=? UNION SELECT n.needs_id FROM needs n JOIN up ON n.task_id=up.id) SELECT 1 FROM up WHERE id=?', r.needs_id, r.task_id)) db.run('DELETE FROM needs WHERE task_id=? AND needs_id=?', r.task_id, r.needs_id);
    }
    db.run('DELETE FROM trash WHERE id=?', item.id);
    return root[1];
  }
  function missing(item, table, id) {
    const what = table === 'tasks' ? 'task' : 'project';
    const holder = db.all('SELECT name,kind,data FROM trash WHERE team_id=? AND id<>?', item.team_id, item.id).find((x) => JSON.parse(x.data).rows.some(([t, r]) => t === table && r.id === id));
    throw new TrashError(holder ? `Restore the ${holder.kind} “${holder.name}” first. This was part of it.` : `This cannot be restored, because the ${what} it belonged to is gone for good.`);
  }
  const purge = () => db.run('DELETE FROM trash WHERE deleted<?', new Date(Date.now() - DAYS * 864e5).toISOString()).changes;
  return { keep, restore, purge };
}
module.exports = { create, TrashError, DAYS };
