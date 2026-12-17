'use strict';
/* Admin page (#/admin, admins only): library scans, duplicate copies, accounts.
   Loaded before app.js; uses its globals (api, esc, $, $$, U, L, toast, renderUsers, ...) at call time. */

const fmtBytes = (b) => {
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b >= 100 || i === 0 ? Math.round(b) : b.toFixed(1)} ${u[i]}`;
};
const fmtAgo = (ts) => {
  if (!ts) return 'never';
  const s = (Date.now() - ts) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 14) return `${Math.round(s / 86400)} days ago`;
  return new Date(ts).toLocaleDateString();
};
const adminCall = async (path, body) => {
  const r = await fetch('api/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Nasify-User': U.name }, body: JSON.stringify(body || {}) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `Failed (${r.status})`);
  return d;
};

let adminTimer = null;
async function renderAdmin(el) {
  if (!U.admin) { el.innerHTML = '<div class="page"><div class="empty"><h2>Admins only</h2></div></div>'; return; }
  el.innerHTML = `<div class="page settings admin">
    <h1>Admin</h1>
    <section><h2>Library</h2><div id="adm-lib"><div class="spinner"></div></div></section>
    <section><h2>Duplicates</h2><div id="adm-dupes"><div class="spinner"></div></div></section>
    <section><h2>Accounts</h2><div id="users-box"><div class="spinner"></div></div></section>
  </div>`;
  renderUsers($('#users-box', el));
  await renderLibraryAdmin($('#adm-lib', el));
  renderDupes($('#adm-dupes', el));
}

// ---------------------------------------------------------------- library
async function renderLibraryAdmin(box) {
  clearTimeout(adminTimer);
  let o;
  try { o = await api('admin/overview'); } catch (e) { box.textContent = `Could not load: ${e.message}`; return; }
  if (!box.isConnected) return;
  const s = o.scan;
  const groups = ['Hi-res lossless', 'CD-quality lossless', 'Lossy 256–320 kbps', 'Lossy 160–249 kbps', 'Lossy under 160 kbps'].filter((g) => o.formats[g]);
  const maxBytes = Math.max(1, ...groups.map((g) => o.formats[g].bytes));
  box.innerHTML = `
    <div class="stat-tiles">
      <div class="tile"><b>${o.tracks.toLocaleString()}</b><span>songs</span></div>
      <div class="tile"><b>${o.albums.toLocaleString()}</b><span>albums</span></div>
      <div class="tile"><b>${o.artists.toLocaleString()}</b><span>artists</span></div>
      <div class="tile"><b>${fmtBytes(o.bytes)}</b><span>on the NAS</span></div>
    </div>
    <div class="set-row"><div><div class="lbl">${s.running ? `${s.full ? 'Full re-read' : 'Scan'} in progress` : 'Last scan'}</div>
      <div class="hint" id="adm-scanline">${s.running
        ? `${s.done.toLocaleString()} of ${s.found.toLocaleString()}+ files checked · started ${fmtAgo(s.startedAt)}`
        : `${o.scannedAt ? `${new Date(o.scannedAt).toLocaleString()} (${fmtAgo(o.scannedAt)})` : 'Never'} · rescans run automatically every few hours · music folder <code>${esc(o.musicDir)}</code>`}</div></div>
      <div class="btns"><button class="pill-btn" id="adm-rescan" ${s.running ? 'disabled' : ''} title="Find new, changed and removed files. Usually a few minutes.">Rescan now</button>
        <button class="pill-btn ghost" id="adm-full" ${s.running ? 'disabled' : ''} title="Read every file's tags again, even unchanged ones. About 30 minutes.">Full re-read</button></div></div>
    <div class="hint">Use <b>Rescan now</b> after adding music. Use <b>Full re-read</b> after fixing tags in a way that doesn't change the files' dates, or if something looks stale.</div>
    <h3>Quality</h3>
    <div class="qbars">${groups.map((g) => `<div class="qbar"><span class="ql">${g}</span><span class="bar"><i style="width:${(o.formats[g].bytes / maxBytes * 100).toFixed(1)}%"></i></span><span class="qn">${o.formats[g].files.toLocaleString()} files · ${fmtBytes(o.formats[g].bytes)}</span></div>`).join('')}</div>
    ${o.failed ? `<details class="adm-errors"><summary>${o.failed.toLocaleString()} files couldn't be read</summary><div class="err-list"><div class="spinner"></div></div></details>` : '<div class="hint">Every file was read without errors.</div>'}
    ${o.hiddenFiles ? `<div class="hint">${o.hiddenFiles.toLocaleString()} files are in hidden copies (see Duplicates).</div>` : ''}
    <h3>Lyrics and videos</h3>
    <label class="set-row chk-row"><div><div class="lbl">Look up lyrics online</div>
      <div class="hint">When a song has no lyrics in its tags or in a .lrc file next to it, ask LRCLIB (lrclib.net, a free lyrics database).
        Only the song's title, artist and length are sent, nothing about who is listening. Answers are saved on this server, so each song is looked up once.</div></div>
      <input type="checkbox" id="adm-lyrics" ${o.lyricsOnline ? 'checked' : ''}></label>
    <label class="set-row chk-row"><div><div class="lbl">Look up Billboard charts online</div>
      <div class="hint">For "top 10 on a date" playlists: fetch that week's Billboard Hot 100 from a public chart archive on GitHub. Only the chart date is sent.
        Years 1920–2018 come from the Billboard Year End folders on the NAS and need nothing online.</div></div>
      <input type="checkbox" id="adm-charts" ${o.chartsOnline ? 'checked' : ''}></label>
    <div class="hint">Videos: ${o.videos ? `${o.videos.running ? `looking for videos (${o.videos.done} of ${o.videos.found} checked)… ` : ''}${o.videos.count.toLocaleString()} found in <code>${esc(o.videos.dir)}</code>${o.videos.scannedAt ? `, last checked ${fmtAgo(o.videos.scannedAt)}` : ''}.
      ${o.videos.modes?.unsupported ? `${o.videos.modes.unsupported} can't be played in a browser.` : ''} Videos are checked again with every rescan.` : 'not available'}</div>`;
  const start = async (full) => {
    if (full && !confirm('Re-read the tags of every file on the NAS? This takes about 30 minutes. The app keeps working while it runs.')) return;
    try { const r = await adminCall('admin/rescan', { full }); toast(r.started ? (full ? 'Full re-read started' : 'Rescan started') : 'A scan is already running'); } catch (e) { toast(e.message); }
    renderLibraryAdmin(box);
  };
  $('#adm-rescan', box).onclick = () => start(false);
  $('#adm-full', box).onclick = () => start(true);
  $('#adm-charts', box).onchange = async (e) => {
    try { await adminCall('admin/settings', { chartsOnline: e.target.checked }); toast(e.target.checked ? 'Online chart lookup on' : 'Online chart lookup off'); }
    catch (err) { toast(err.message); e.target.checked = !e.target.checked; }
  };
  $('#adm-lyrics', box).onchange = async (e) => {
    try { await adminCall('admin/settings', { lyricsOnline: e.target.checked }); toast(e.target.checked ? 'Online lyrics lookup on' : 'Online lyrics lookup off'); }
    catch (err) { toast(err.message); e.target.checked = !e.target.checked; }
  };
  const det = $('.adm-errors', box);
  if (det) det.ontoggle = async () => {
    if (!det.open || det.dataset.loaded) return;
    det.dataset.loaded = 1;
    const list = await api('admin/errors');
    $('.err-list', det).innerHTML = `<table class="users"><tr><th>File</th><th>Problem</th></tr>${list.map((e) => `<tr><td class="path">${esc(e.path)}</td><td class="hint">${esc(e.error)}</td></tr>`).join('')}</table>`;
  };
  if (s.running) adminTimer = setTimeout(() => { if (route.name === 'admin' && box.isConnected && !det?.open) renderLibraryAdmin(box); }, 4000);
  else pollStatus();
}

// ---------------------------------------------------------------- duplicates
async function renderDupes(box, q = '') {
  let d, o;
  try { [d, o] = await Promise.all([api(`admin/duplicates?limit=150&q=${encodeURIComponent(q)}`), api('admin/overview')]); } catch (e) { box.textContent = `Could not load: ${e.message}`; return; }
  if (!box.isConnected) return;
  box.innerHTML = `
    <div class="set-row"><div><div class="lbl">${o.albumsWithCopies.toLocaleString()} albums have more than one copy</div>
      <div class="hint">The extra copies take up <b>${fmtBytes(o.redundantBytes)}</b>. For each album, one copy is the default:
        the one you pick here, or else the best quality. Everyone gets that copy unless their own Audio quality setting or a choice on the album page says otherwise.</div></div>
      <a class="pill-btn ghost" href="api/admin/duplicates.csv" download title="Every file in a non-default copy, for cleaning up on the NAS">Download list (CSV)</a></div>
    <div class="hint">Nasify never deletes or changes files: the NAS is mounted read-only. <b>Hide</b> removes a copy from the app for everyone; playlists that used it switch to another copy of the same song.
      The CSV lists the files in the non-default copies, in case you want to delete them on the NAS yourself. Check rows marked "folder also holds other albums" first: those folders are compilations or curated lists.</div>
    <input class="field adm-search" id="dupe-q" type="search" placeholder="Filter by artist or album" value="${esc(q)}">
    <div class="dupe-list">${d.albums.map(dupeRow).join('') || '<div class="hint">No matches.</div>'}</div>
    ${d.total > d.albums.length ? `<div class="hint">Showing the ${d.albums.length} albums whose extra copies take the most space, out of ${d.total.toLocaleString()}. Filter to find others.</div>` : ''}
    ${d.hidden.length ? `<h3>Hidden copies</h3><table class="users">${d.hidden.map((h) => `<tr><td class="path">${esc(h.key)}</td><td class="hint">${h.files} files</td><td><button class="link-btn" data-unhide="${esc(h.key)}">Unhide</button></td></tr>`).join('')}</table>` : ''}`;
  let t;
  $('#dupe-q', box).oninput = (e) => { clearTimeout(t); t = setTimeout(() => renderDupes(box, e.target.value.trim()).then(() => { const i = $('#dupe-q', box); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }), 300); };
  box.onclick = async (e) => {
    const b = e.target.closest('[data-pin],[data-unpin],[data-hide],[data-unhide]'); if (!b) return;
    try {
      if (b.dataset.pin) await adminCall('admin/pin', { album: b.closest('[data-album]').dataset.album, key: b.dataset.pin });
      else if (b.dataset.unpin != null) await adminCall('admin/pin', { album: b.closest('[data-album]').dataset.album, key: null });
      else if (b.dataset.hide) {
        if (!confirm(`Hide this copy from Nasify for everyone?\n\n${b.dataset.hide}\n\nThe files stay on the NAS, and you can unhide it later.`)) return;
        await adminCall('admin/hide', { key: b.dataset.hide, hidden: true });
      } else await adminCall('admin/hide', { key: b.dataset.unhide, hidden: false });
    } catch (err) { toast(err.message); return; }
    const open = [...$$('details[open][data-album]', box)].map((x) => x.dataset.album);
    await renderDupes(box, $('#dupe-q', box)?.value.trim() || '');
    for (const id of open) { const x = box.querySelector(`details[data-album="${id}"]`); if (x) x.open = true; }
    if (await loadLibrary()) renderSide();
    toast('Saved');
  };
}
function dupeRow(a) {
  return `<details class="dupe" data-album="${a.id}"><summary><span class="dt"><b>${esc(a.name)}</b> · ${esc(a.artist)}${a.year ? ` · ${a.year}` : ''}</span>
      <span class="hint">${a.copies} copies · ${fmtBytes(a.redundantBytes)} extra</span></summary>
    <table class="users eds">${a.editions.map((e) => `<tr>
      <td><div class="path">${esc(e.key)}</div><div class="hint">${esc(e.quality)} · ${e.songs} songs · ${fmtBytes(e.bytes)}${e.shared ? ' · folder also holds other albums' : ''}</div></td>
      <td class="tags">${e.kept ? `<span class="tag-admin">${e.pinned ? 'default (pinned)' : 'default'}</span>` : ''}</td>
      <td class="acts">${e.pinned ? '<button class="link-btn" data-unpin>Unpin</button>' : e.kept ? '' : `<button class="link-btn" data-pin="${esc(e.key)}">Make default</button>`}
        ${e.kept ? '' : `<button class="link-btn danger" data-hide="${esc(e.key)}">Hide</button>`}</td></tr>`).join('')}</table>
    <a class="hint" href="#/album/${a.id}">Open album</a></details>`;
}
