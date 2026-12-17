'use strict';
// GitHub REST client and issue sync. GitHub cannot reach a private address with
// webhooks, so changes are polled.

class GitHubError extends Error {
  constructor(message, status, limited = false) { super(message); this.status = status; this.limited = limited; }
}

// Issue numbers of this repository that a text mentions: #12, GH-12, owner/repo#12 or the issue's address.
function mentioned(text, repo) {
  const out = new Set(), same = (r) => r.toLowerCase() === repo.toLowerCase();
  const plain = String(text || '').replace(/<!--[\s\S]*?-->/g, '');
  for (const m of plain.matchAll(/(?<![\w&/.-])(?:([\w.-]+\/[\w.-]+)?#|GH-)(\d{1,7})\b/gi)) if (!m[1] || same(m[1])) out.add(Number(m[2]));
  for (const m of plain.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d{1,7})\b/gi)) if (same(m[1])) out.add(Number(m[2]));
  return out;
}

// onCompletion(taskId, done), before(taskId) and after(taskId, what before returned) run inside the sync's transaction.
// onSynced(projectId) runs once it is saved.
function create({ db, api = 'https://api.github.com', onCompletion = () => {}, before = () => null, after = () => {}, onSynced = async () => {} }) {
  // With tag (an object), asks only for what changed since last time and returns null when nothing did.
  async function call(token, method, path, body, tag) {
    let res;
    try {
      res = await fetch(api + path, {
        method,
        headers: {
          Accept: 'application/vnd.github+json', 'User-Agent': 'tasktracker',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(tag?.etag ? { 'If-None-Match': tag.etag } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000),
      });
    } catch { throw new GitHubError('Could not reach GitHub. Check the server\'s internet connection.', 0); }
    if (tag && res.status === 304) return null;
    if (!res.ok) {
      const limited = res.headers.get('x-ratelimit-remaining') === '0' || res.status === 429;
      const why = limited ? 'GitHub rate limit reached. Try again later.'
        : res.status === 401 ? 'GitHub rejected the token. It may have expired or been revoked.'
        : res.status === 403 ? 'The GitHub token does not have permission for this.'
        : res.status === 404 ? 'Not found on GitHub, or the token has no access to it.'
        : res.status === 410 ? 'Issues are turned off for this repository, or the issue was deleted.'
        : `GitHub returned an error (${res.status}).`;
      throw new GitHubError(why, res.status, limited);
    }
    if (tag) tag.next = res.headers.get('etag');
    return res.json();
  }

  async function pages(token, path, max) {
    const out = [];
    for (let page = 1; page <= max; page++) {
      const rows = await call(token, 'GET', `${path}&per_page=100&page=${page}`);
      out.push(...rows);
      if (rows.length < 100) return out;
    }
    throw new GitHubError(`More than ${max * 100} results, which is more than one sync can read.`, 0);
  }

  const tokenFor = (teamId) => {
    const row = db.get('SELECT token_enc FROM github WHERE team_id=?', teamId);
    if (!row) throw new GitHubError('This team is not connected to GitHub.', 0);
    return db.decrypt(row.token_enc);
  };

  const fields = (i) => ({
    title: i.title, notes: i.body || '', url: i.html_url, updated: i.updated_at,
    pr: i.pull_request ? 1 : 0,
    completed: i.state === 'closed' ? (i.closed_at || i.updated_at) : null,
    labels: JSON.stringify((i.labels || []).map((l) => (typeof l === 'string' ? l : l.name)).slice(0, 10)),
  });

  const prState = (i) => (i.pull_request.merged_at ? 'merged' : i.state === 'closed' ? 'closed' : i.draft ? 'draft' : 'open');
  function savePull(projectId, repo, i) {
    db.run("DELETE FROM gh_links WHERE project_id=? AND repo=? AND kind='pr' AND ref=?", projectId, repo, String(i.number));
    for (const n of mentioned(`${i.title}\n${i.body || ''}`, repo)) {
      if (n !== i.number) db.run("INSERT INTO gh_links VALUES(?,?,?,'pr',?,?,?,?,?,?)", projectId, repo, n, String(i.number), i.title.slice(0, 300), i.html_url, prState(i), i.user?.login || null, i.created_at);
    }
  }
  function saveCommit(projectId, repo, c) {
    for (const n of mentioned(c.commit.message, repo)) {
      db.run("INSERT OR IGNORE INTO gh_links VALUES(?,?,?,'commit',?,?,?,NULL,?,?)", projectId, repo, n, c.sha, c.commit.message.split('\n')[0].slice(0, 300), c.html_url,
        c.author?.login || c.commit.author?.name || null, c.commit.committer?.date || c.commit.author?.date || new Date().toISOString());
    }
  }
  // Up to `max` pages of the newest rows.
  async function newest(token, path, max) {
    const out = [];
    for (let page = 1; page <= max; page++) {
      const rows = await call(token, 'GET', `${path}per_page=100&page=${page}`);
      out.push(...rows);
      if (rows.length < 100) break;
    }
    return out;
  }
  const tags = new Map();
  // Commits are read newest first, not by date: a commit can be pushed long after it was made.
  // Trouble here never stops issues from syncing.
  async function readCommits(token, repo, projectId, first) {
    const key = `${projectId} ${repo}`, tag = { etag: first ? null : tags.get(key) };
    try {
      if (first) return { commits: await newest(token, `/repos/${repo}/commits?`, 3), read: true };
      const commits = await call(token, 'GET', `/repos/${repo}/commits?per_page=100&page=1`, undefined, tag);
      return { commits: commits || [], read: true, done: () => { if (tag.next) tags.set(key, tag.next); } };
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      if (e.status === 409) return { commits: [], read: true }; // an empty repository
      const denied = [403, 404].includes(e.status) && !e.limited;
      return { commits: [], read: denied, error: denied ? 'Commits cannot be read. Give the team’s GitHub token read access to Contents.' : `Commits could not be read. ${e.message}` };
    }
  }

  const running = new Map();
  // First sync brings in open issues and PRs; later ones read everything changed since.
  function sync(projectId) {
    if (running.has(projectId)) return running.get(projectId);
    const p = doSync(projectId).finally(() => running.delete(projectId));
    running.set(projectId, p);
    return p;
  }

  async function doSync(projectId) {
    const project = db.get('SELECT * FROM projects WHERE id=?', projectId);
    if (!project?.gh_repo) throw new GitHubError('This project is not linked to a repository.', 0);
    const repo = project.gh_repo;
    const started = new Date(Date.now() - 60000).toISOString();
    try {
      const query = project.gh_synced ? `state=all&since=${encodeURIComponent(project.gh_synced)}` : 'state=open';
      const token = tokenFor(project.team_id), first = project.gh_linked !== repo;
      const issues = await pages(token, `/repos/${repo}/issues?${query}&sort=created&direction=asc`, 20);
      // The first time, look back through earlier pull requests too, including finished ones.
      const earlier = first ? await newest(token, `/repos/${repo}/issues?state=all&sort=updated&direction=desc&`, 3) : [];
      // Also look back once commits can be read again after trouble.
      const code = await readCommits(token, repo, projectId, first || !!project.gh_code_error);
      const result = db.tx(() => {
        // The link may have changed while we were waiting on GitHub.
        if (db.get('SELECT gh_repo FROM projects WHERE id=?', projectId)?.gh_repo !== repo) return { added: 0, updated: 0 };
        const section = db.get('SELECT id FROM sections WHERE project_id=? ORDER BY pos LIMIT 1', projectId).id;
        let pos = db.get('SELECT COALESCE(MAX(pos),0) n FROM tasks WHERE project_id=?', projectId).n;
        let added = 0, updated = 0;
        for (const i of [...earlier, ...issues]) if (i.pull_request) savePull(projectId, repo, i);
        for (const c of code.commits) saveCommit(projectId, repo, c);
        for (const issue of issues) {
          const f = fields(issue);
          const task = db.get('SELECT id,gh_updated,completed FROM tasks WHERE COALESCE(gh_home,project_id)=? AND gh_repo=? AND gh_number=?', projectId, repo, issue.number);
          if (task) {
            if (task.gh_updated >= f.updated) continue;
            const was = before(task.id);
            db.run('UPDATE tasks SET title=?,notes=?,completed_by=CASE WHEN ? IS NULL OR completed IS NULL THEN NULL ELSE completed_by END,completed=?,gh_url=?,gh_updated=?,gh_pr=?,gh_labels=? WHERE id=?',
              f.title, f.notes, f.completed, f.completed, f.url, f.updated, f.pr, f.labels, task.id);
            if (!f.completed !== !task.completed) onCompletion(task.id, !!f.completed);
            after(task.id, was);
            updated++;
          } else if (!f.completed && !db.get('SELECT 1 FROM gh_ignored WHERE project_id=? AND repo=? AND number=?', projectId, repo, issue.number)) {
            const id = db.insert(`INSERT INTO tasks(project_id,section_id,title,notes,pos,created,gh_repo,gh_number,gh_url,gh_updated,gh_pr,gh_labels)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, projectId, section, f.title, f.notes, ++pos, issue.created_at, repo, issue.number, f.url, f.updated, f.pr, f.labels);
            after(id, null);
            added++;
          }
        }
        db.run('UPDATE projects SET gh_synced=?,gh_error=NULL,gh_code_error=?,gh_linked=? WHERE id=?', started, code.error || null, code.read ? repo : project.gh_linked, projectId);
        return { added, updated };
      });
      code.done?.();
      await onSynced(projectId);
      return result;
    } catch (e) {
      if (e instanceof GitHubError) db.run('UPDATE projects SET gh_error=? WHERE id=?', e.message, projectId);
      throw e;
    }
  }

  async function syncAll() {
    const rows = db.all(`SELECT p.id FROM projects p JOIN github g ON g.team_id=p.team_id WHERE p.gh_repo IS NOT NULL AND p.archived=0`);
    for (const { id } of rows) {
      try { await sync(id); } catch (e) { console.error(`sync project ${id}: ${e.message}`); }
    }
  }

  return {
    sync, syncAll,
    whoami: async (token) => (await call(token, 'GET', '/user')).login,
    async repos(teamId) {
      const rows = await pages(tokenFor(teamId), '/user/repos?sort=pushed', 10);
      return rows.map((r) => ({ name: r.full_name, private: r.private, open: r.open_issues_count, description: r.description || '' }));
    },
    checkRepo: async (teamId, repo) => (await call(tokenFor(teamId), 'GET', `/repos/${repo}`)).full_name,
    // Completing a task never closes a pull request: that would discard someone's work.
    async push(project, task, changed) {
      const body = {};
      if (changed.title) body.title = task.title;
      if (changed.notes) body.body = task.notes;
      if (changed.completed && !task.gh_pr) body.state = task.completed ? 'closed' : 'open';
      if (!Object.keys(body).length) return;
      const i = await call(tokenFor(project.team_id), 'PATCH', `/repos/${task.gh_repo}/issues/${task.gh_number}`, body);
      db.run('UPDATE tasks SET gh_updated=? WHERE id=?', i.updated_at, task.id);
    },
    async createIssue(project, task) {
      const i = await call(tokenFor(project.team_id), 'POST', `/repos/${project.gh_repo}/issues`, { title: task.title, body: task.notes });
      db.tx(() => {
        // A sync may have picked the new issue up already.
        db.run('DELETE FROM tasks WHERE project_id=? AND gh_repo=? AND gh_number=?', project.id, project.gh_repo, i.number);
        db.run('UPDATE tasks SET gh_repo=?,gh_number=?,gh_url=?,gh_updated=? WHERE id=?', project.gh_repo, i.number, i.html_url, i.updated_at, task.id);
      });
    },
  };
}
module.exports = { create, mentioned, GitHubError };
