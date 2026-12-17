'use strict';
// Automatic rules: "when this happens to a task, do that". A rule belongs to a project and acts on its top-level tasks.
// cause is { type, value, contains } and effects is a list of { type, value }. value is an id, a name or "field:choice".
const CAUSES = ['added', 'moved', 'completed', 'label', 'priority', 'assigned', 'field'];
const EFFECTS = ['move', 'complete', 'assign', 'priority', 'label', 'field', 'due', 'tell'];
const PRIORITY = { high: 'High', medium: 'Medium', low: 'Low' };

// tools: { fail, text, post, release, startNext, labelsOf, dayOf, plusDays, now }
function create(db, tools) {
  const { fail, text, post, release, startNext, labelsOf, dayOf, plusDays, now } = tools;
  const sectionName = (p, id) => db.get('SELECT name FROM sections WHERE id=? AND project_id=?', Number(id), p.id)?.name;
  const personName = (p, id) => db.get('SELECT u.name FROM team_members m JOIN users u ON u.id=m.user_id WHERE m.team_id=? AND u.id=? AND u.disabled=0', p.team_id, Number(id))?.name;
  // "12:a1" is choice a1 of field 12. A yes/no field has only "12:1".
  const choiceOf = (p, v) => {
    const [id, option] = String(v).split(':'), f = db.get("SELECT * FROM fields WHERE id=? AND project_id=? AND type IN ('choice','check')", Number(id), p.id);
    const name = f && (f.type === 'check' ? option === '1' && 'Yes' : JSON.parse(f.options).find((o) => o.id === option)?.name);
    return name ? { id: f.id, option, field: f.name, name } : null;
  };

  // The rule in words, and whether something it needs is gone.
  function describe(p, { cause, effects }) {
    let broken = false;
    const need = (x) => { if (!x) broken = true; return x || '(deleted)'; }, q = (x) => `“${need(x)}”`;
    const setTo = (v) => { const c = choiceOf(p, v); return c ? `${c.field} to “${c.name}”` : need(null); };
    const when = {
      added: () => 'a task is added', moved: () => `a task is put in ${q(sectionName(p, cause.value))}`, completed: () => 'a task is completed',
      label: () => `a task gets the label ${q(cause.value)}`, priority: () => `a task gets ${PRIORITY[cause.value]} priority`,
      assigned: () => `a task is assigned to ${cause.value ? need(personName(p, cause.value)) : 'anyone'}`, field: () => `someone sets ${setTo(cause.value)}`,
    }[cause.type]();
    const then = effects.map((e) => ({
      move: () => `move it to ${q(sectionName(p, e.value))}`, complete: () => 'complete it', assign: () => (e.value ? `assign it to ${need(personName(p, e.value))}` : 'remove its assignee'),
      priority: () => (e.value ? `give it ${PRIORITY[e.value]} priority` : 'clear its priority'), label: () => `add the label ${q(e.value)}`, field: () => `set ${setTo(e.value)}`,
      due: () => `make it due ${e.value === 0 ? 'the same day' : `${e.value} day${e.value === 1 ? '' : 's'} later`} if it has no due date`, tell: () => `tell ${need(personName(p, e.value))}`,
    }[e.type]()));
    const list = then.length > 1 ? `${then.slice(0, -1).join(', ')} and ${then.at(-1)}` : then[0];
    return { text: `When ${when}${cause.contains ? ` and its name contains “${cause.contains}”` : ''}, ${list}.`, broken };
  }

  function check(p, b) {
    const c = b.cause || {}, list = Array.isArray(b.effects) ? b.effects : [];
    if (!CAUSES.includes(c.type)) fail(400, 'Choose when the rule runs.');
    if (!list.length || list.length > 5) fail(400, 'A rule needs between 1 and 5 actions.');
    const value = (type, v, effect) => {
      if (type === 'label') return text(v, 'Label', 30);
      if (type === 'priority') return !v && effect ? null : Object.hasOwn(PRIORITY, v) ? v : fail(400, 'Choose a priority.');
      if (type === 'moved' || type === 'move') return sectionName(p, v) ? Number(v) : fail(400, 'Choose a section.');
      if (type === 'assigned' || type === 'assign') return !v ? null : personName(p, v) ? Number(v) : fail(400, 'Choose someone in this team.');
      if (type === 'tell') return personName(p, v) ? Number(v) : fail(400, 'Choose who to tell.');
      if (type === 'field') return choiceOf(p, v) ? String(v) : fail(400, 'Choose a field and its value.');
      if (type === 'due') return Number.isInteger(v) && v >= 0 && v <= 365 ? v : fail(400, 'Choose between 0 and 365 days.');
      return null;
    };
    const cause = { type: c.type, value: value(c.type, c.value, false), contains: text(c.contains, 'Words', 100, { optional: true }) || undefined };
    return { cause, effects: list.map((e) => (EFFECTS.includes(e?.type) ? { type: e.type, value: value(e.type, e.value, true) } : fail(400, 'Choose what the rule does.'))) };
  }

  const FIELDS = 'SELECT v.field_id id,v.value FROM field_values v JOIN fields f ON f.id=v.field_id JOIN tasks t ON t.id=v.task_id AND f.project_id=t.project_id WHERE v.task_id=?';
  // What rules look at. Take one before a change, and hand it to run() after.
  const snapshot = (id) => {
    const t = db.get('SELECT * FROM tasks WHERE id=?', id);
    return t && { ...t, fields: Object.fromEntries(db.all(FIELDS, id).map((f) => [f.id, f.value])) };
  };
  const labels = (t) => (t ? [...JSON.parse(t.labels), ...JSON.parse(t.gh_labels)].map((l) => l.toLowerCase()) : []);
  function events(a, b) {
    const out = [];
    if (!a || a.project_id !== b.project_id) { out.push(['added']); a = null; }
    if (a?.section_id !== b.section_id) out.push(['moved', b.section_id]);
    if (!a?.completed && b.completed) out.push(['completed']);
    const had = labels(a);
    for (const l of labels(b)) if (!had.includes(l)) out.push(['label', l]);
    if (b.priority && a?.priority !== b.priority) out.push(['priority', b.priority]);
    if (b.assignee_id && a?.assignee_id !== b.assignee_id) out.push(['assigned', b.assignee_id]);
    for (const [f, v] of Object.entries(b.fields)) if (a?.fields[f] !== v) out.push(['field', `${f}:${v}`]);
    return out;
  }
  const matches = ({ cause: c }, list, t) => (!c.contains || t.title.toLowerCase().includes(c.contains.toLowerCase()))
    && list.some(([type, v]) => type === c.type && (c.value === null || c.value === undefined || (type === 'label' ? c.value.toLowerCase() === v : c.value === v)));

  function apply(p, id, e, by, about, out) {
    const t = db.get('SELECT * FROM tasks WHERE id=?', id), set = (k, v) => db.run(`UPDATE tasks SET ${k}=? WHERE id=?`, v, id);
    if (e.type === 'move' && t.section_id !== e.value) {
      db.run('UPDATE tasks SET section_id=?,pos=(SELECT COALESCE(MAX(pos),0)+1 FROM tasks WHERE project_id=?) WHERE id=?', e.value, p.id, id);
    } else if (e.type === 'complete' && !t.completed) {
      db.run('UPDATE tasks SET completed=?,completed_by=? WHERE id=?', now(), by?.id || null, id);
      release(id, by); out.next = startNext(id); out.completed = true;
    } else if (e.type === 'assign' && t.assignee_id !== e.value) {
      set('assignee_id', e.value);
      if (e.value && e.value !== by?.id) { if (by) post('assigned', by.id, e.value, t.title, id); else post('rule', null, e.value, about, id); }
    } else if (e.type === 'priority') set('priority', e.value);
    else if (e.type === 'label' && !labels(t).includes(e.value.toLowerCase()) && JSON.parse(t.labels).length < 10) set('labels', labelsOf(p.team_id, [...JSON.parse(t.labels), e.value]));
    else if (e.type === 'field') { const c = choiceOf(p, e.value); db.run('INSERT INTO field_values VALUES(?,?,?) ON CONFLICT DO UPDATE SET value=excluded.value', id, c.id, c.option); }
    else if (e.type === 'due' && !t.due) {
      const due = plusDays(dayOf(new Date()), e.value);
      db.run('UPDATE tasks SET due=?,repeat_day=?,start=MIN(start,?) WHERE id=?', due, Number(due.slice(8)), due, id);
    } else if (e.type === 'tell' && e.value !== by?.id) post('rule', null, e.value, about, id);
  }

  // Call inside the transaction that changed the task. One rule can set off another, but each runs at most once.
  // Returns null, or what ran and what those rules changed, so that it can be undone.
  function run(id, before, by = null) {
    const first = snapshot(id);
    if (!first || first.parent_id) return null;
    const p = db.get('SELECT * FROM projects WHERE id=?', first.project_id);
    const rules = db.all('SELECT * FROM rules WHERE project_id=? AND active=1 ORDER BY id', p.id).map((r) => ({ id: r.id, cause: JSON.parse(r.cause), effects: JSON.parse(r.effects) }));
    const out = { ran: [], next: null, completed: false };
    for (let a = before, b = first, left = rules; left.length;) {
      const list = events(a, b), due = list.length ? left.filter((r) => matches(r, list, b)) : [];
      if (!due.length) break;
      left = left.filter((r) => !due.includes(r));
      for (const r of due) {
        const { text: about, broken } = describe(p, r);
        if (broken) continue;
        for (const e of r.effects) apply(p, id, e, by, about, out);
        db.run('UPDATE rules SET runs=runs+1,last_run=? WHERE id=?', now(), r.id);
        out.ran.push(about);
      }
      a = b; b = snapshot(id);
    }
    if (!out.ran.length) return null;
    const last = snapshot(id), was = {};
    for (const k of ['assignee_id', 'priority', 'start', 'due']) if (first[k] !== last[k]) was[k] = first[k];
    if (first.labels !== last.labels) was.labels = JSON.parse(first.labels);
    if (!first.completed !== !last.completed) was.completed = !!first.completed;
    for (const [f, v] of Object.entries(last.fields)) if (first.fields[f] !== v) (was.fields ||= {})[f] = first.fields[f] ?? null;
    return { ...out, was, section_id: first.section_id !== last.section_id ? first.section_id : null };
  }
  const list = (p) => db.all('SELECT * FROM rules WHERE project_id=? ORDER BY id', p.id).map((r) => {
    const rule = { cause: JSON.parse(r.cause), effects: JSON.parse(r.effects) };
    return { id: r.id, active: r.active, runs: r.runs, last_run: r.last_run, ...rule, ...describe(p, rule) };
  });
  return { check, describe, snapshot, run, list };
}
module.exports = { create };
