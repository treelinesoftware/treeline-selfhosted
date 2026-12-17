'use strict';
/* Lyrics view (#/lyrics), karaoke screen (CD+G graphics) and the Karaoke page (#/karaoke).
   Loaded before app.js; uses its globals (L, U, P, cur, audio, route, go, render, api, esc, $, $$, ...) at call time. */

// ---------------------------------------------------------------- CD+G decoder
// CD+G: 300 packets of 24 bytes per second; the screen is 300x216 pixels in 6x12 tiles, 16 colours.
class CDGPlayer {
  constructor(canvas, buf) {
    this.ctx = canvas.getContext('2d');
    this.data = new Uint8Array(buf);
    this.packets = Math.floor(this.data.length / 24);
    this.img = this.ctx.createImageData(300, 216);
    this.reset();
  }
  reset() {
    this.px = new Uint8Array(300 * 216);
    this.pal = Array.from({ length: 16 }, () => [0, 0, 0]);
    this.pos = 0; this.hOff = 0; this.vOff = 0; this.dirty = true;
  }
  // Bring the screen up to the given playback time; going backwards replays from the start (fast).
  render(sec) {
    const target = Math.min(this.packets, Math.max(0, Math.floor(sec * 300)));
    if (target < this.pos) this.reset();
    while (this.pos < target) this.exec(this.pos++ * 24);
    if (this.dirty) this.draw();
  }
  exec(o) {
    const d = this.data;
    if ((d[o] & 0x3f) !== 0x09) return;
    const b = o + 4;
    switch (d[o + 1] & 0x3f) {
      case 1: this.px.fill(d[b] & 15); this.dirty = true; break;                 // memory preset
      case 2: {                                                                  // border preset
        const c = d[b] & 15;
        for (let y = 0; y < 216; y++) for (let x = 0; x < 300; x++) if (x < 6 || x >= 294 || y < 12 || y >= 204) this.px[y * 300 + x] = c;
        this.dirty = true; break;
      }
      case 6: this.tile(b, false); break;                                        // tile block
      case 38: this.tile(b, true); break;                                        // tile block (XOR)
      case 20: this.scroll(b, false); break;                                     // scroll, fill with colour
      case 24: this.scroll(b, true); break;                                      // scroll, wrap around
      case 30: this.palette(b, 0); break;                                        // colours 0-7
      case 31: this.palette(b, 8); break;                                        // colours 8-15
    }
  }
  tile(b, xor) {
    const d = this.data;
    const c0 = d[b] & 15, c1 = d[b + 1] & 15, x0 = (d[b + 3] & 63) * 6, y0 = (d[b + 2] & 31) * 12;
    if (x0 + 6 > 300 || y0 + 12 > 216) return;
    for (let i = 0; i < 12; i++) {
      const bits = d[b + 4 + i] & 63;
      const p = (y0 + i) * 300 + x0;
      for (let j = 0; j < 6; j++) {
        const v = (bits >> (5 - j)) & 1 ? c1 : c0;
        this.px[p + j] = xor ? this.px[p + j] ^ v : v;
      }
    }
    this.dirty = true;
  }
  scroll(b, wrap) {
    const d = this.data;
    const color = d[b] & 15, hs = d[b + 1] & 63, vs = d[b + 2] & 63;
    const hCmd = (hs & 0x30) >> 4, vCmd = (vs & 0x30) >> 4;
    this.hOff = Math.min(5, hs & 7); this.vOff = Math.min(11, vs & 15);
    const dx = hCmd === 1 ? 6 : hCmd === 2 ? -6 : 0, dy = vCmd === 1 ? 12 : vCmd === 2 ? -12 : 0;
    if (dx || dy) {
      const src = this.px, out = new Uint8Array(300 * 216);
      for (let y = 0; y < 216; y++) for (let x = 0; x < 300; x++) {
        let sx = x - dx, sy = y - dy;
        if (wrap) { sx = (sx + 300) % 300; sy = (sy + 216) % 216; out[y * 300 + x] = src[sy * 300 + sx]; }
        else out[y * 300 + x] = sx < 0 || sx >= 300 || sy < 0 || sy >= 216 ? color : src[sy * 300 + sx];
      }
      this.px = out;
    }
    this.dirty = true;
  }
  palette(b, first) {
    const d = this.data;
    for (let i = 0; i < 8; i++) {
      const b0 = d[b + 2 * i], b1 = d[b + 2 * i + 1];
      this.pal[first + i] = [((b0 & 0x3c) >> 2) * 17, (((b0 & 3) << 2) | ((b1 & 0x30) >> 4)) * 17, (b1 & 15) * 17];
    }
    this.dirty = true;
  }
  draw() {
    const D = this.img.data;
    for (let y = 0; y < 216; y++) {
      const sy = Math.min(215, y + this.vOff);
      for (let x = 0; x < 300; x++) {
        const c = this.pal[this.px[sy * 300 + Math.min(299, x + this.hOff)]], k = (y * 300 + x) * 4;
        D[k] = c[0]; D[k + 1] = c[1]; D[k + 2] = c[2]; D[k + 3] = 255;
      }
    }
    this.ctx.putImageData(this.img, 0, 0);
    this.dirty = false;
  }
}

// ---------------------------------------------------------------- lyrics view
const lyricsCache = new Map();
let lyricsMode = 'auto';   // 'auto' shows the karaoke screen when a song has one; 'text' always shows words

function renderLyricsBtn() {
  const b = document.getElementById('now-lyrics');
  if (!b) return;
  const t = cur();
  b.hidden = !t;
  b.classList.toggle('on', route.name === 'lyrics');
  b.title = t && L.karaoke?.has(t.id) ? 'Karaoke screen (L)' : 'Lyrics (L)';
  if (!b.onclick) b.onclick = toggleLyricsView;
}
function toggleLyricsView() {
  if (route.name === 'lyrics') { if (history.length > 1) history.back(); else go('#/'); }
  else if (cur()) go('#/lyrics');
}
function lyricsTrackChanged() {
  if ($('#lyr-page')?.dataset.id !== cur()?.id) render();
}
const LYRIC_SOURCE = { file: 'From a lyrics file next to the song', embedded: "From the song's tags", lrclib: 'Lyrics from LRCLIB (lrclib.net)' };

function renderLyrics(el) {
  const t = cur();
  if (!t) { el.innerHTML = '<div class="page"><div class="empty"><h2>Nothing is playing</h2><p>Play a song, then open lyrics with the speech-bubble button or the L key.</p></div></div>'; return; }
  const hasCdg = L.karaoke?.has(t.id);
  const mode = hasCdg && lyricsMode !== 'text' ? 'cdg' : 'text';
  const name = mode === 'cdg' ? karaokeName(t) : { title: t.title, artist: t.artist };
  el.innerHTML = `<div class="page lyrics-page" id="lyr-page" data-id="${t.id}">
    <div class="lyr-head">${art(t.albumId)}
      <div class="meta"><div class="kind">${mode === 'cdg' ? 'Karaoke' : 'Lyrics'}</div><h1>${esc(name.title)}</h1>
        <div class="info">${t.artistId && mode !== 'cdg' ? `<a href="#/artist/${t.artistId}">${esc(name.artist)}</a>` : esc(name.artist)}</div></div>
      <div class="lyr-acts">
        <button class="icon-btn like-btn ${likedSet.has(t.id) ? 'on' : ''}" id="lyr-like" title="${likedSet.has(t.id) ? 'Remove from Favorites' : 'Add to Favorites'} (F)">${likedSet.has(t.id) ? ICON.heartOn : ICON.heart}</button>
        ${hasCdg ? `<button class="pill-btn ghost" id="lyr-mode">${mode === 'cdg' ? 'Show words only' : 'Show karaoke screen'}</button>` : ''}
        ${mode === 'cdg' ? '<button class="pill-btn ghost" id="lyr-full" title="Full screen">Full screen</button>' : ''}
      </div></div>
    <div id="lyr-body">${mode === 'cdg' ? '<div class="cdg-wrap"><canvas width="300" height="216"></canvas><div class="cdg-msg">Loading karaoke screen…</div></div>' : '<div class="spinner"></div>'}</div>
  </div>`;
  tintHero(t.albumId);
  $('#lyr-like', el).onclick = () => toggleLike(t.id);
  const mb = $('#lyr-mode', el);
  if (mb) mb.onclick = () => { lyricsMode = mode === 'cdg' ? 'text' : 'auto'; render(); };
  if (mode === 'cdg') showCdg(t, $('#lyr-body', el)); else showLyricText(t, $('#lyr-body', el));
}

async function showCdg(t, box) {
  const wrap = $('.cdg-wrap', box), canvas = $('canvas', box);
  const full = $('#lyr-full');
  if (full) full.onclick = () => (document.fullscreenElement ? document.exitFullscreen() : wrap.requestFullscreen?.().catch(() => {}));
  wrap.ondblclick = () => full?.click();
  let buf;
  try {
    const r = await fetch(`api/cdg/${t.id}`);
    if (!r.ok) throw new Error(await r.text());
    buf = await r.arrayBuffer();
  } catch (e) { $('.cdg-msg', wrap).textContent = `Couldn't load the karaoke screen: ${e.message}`; return; }
  if (!wrap.isConnected) return;
  $('.cdg-msg', wrap).remove();
  const player = new CDGPlayer(canvas, buf);
  let raf;
  const loop = () => { if (cur()?.id === t.id) player.render(audio.currentTime); raf = requestAnimationFrame(loop); };
  loop();
  onLeave(() => { cancelAnimationFrame(raf); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); });
}

async function showLyricText(t, box) {
  let d = lyricsCache.get(t.id);
  if (!d) {
    try { d = await api(`lyrics/${t.id}`); } catch (e) { d = { source: null, error: e.message }; }
    if (!d.error) lyricsCache.set(t.id, d);
  }
  if (!box.isConnected || cur()?.id !== t.id) return;
  const credit = d.source ? `<div class="lyr-credit">${esc(LYRIC_SOURCE[d.source] || '')}</div>` : '';
  if (d.instrumental) { box.innerHTML = `<div class="lyr-none"><h2>Instrumental</h2><p>This song has no words.</p></div>${credit}`; return; }
  if (!d.synced && !d.plain) {
    box.innerHTML = `<div class="lyr-none"><h2>No lyrics found</h2><p>${esc(d.error || "Lyrics for this song aren't in its tags or in a .lrc file next to it, and weren't found online.")}</p></div>`;
    return;
  }
  if (!d.synced) { box.innerHTML = `<div class="lyr-plain">${esc(d.plain)}</div>${credit}`; return; }

  // Time-synced lyrics: highlight the current line, keep it in view, click a line to jump there.
  const lines = d.synced;
  box.innerHTML = `<div class="lyr-lines">${lines.map(([ms, text], i) => `<p data-i="${i}" data-t="${ms}">${esc(text) || '♪'}</p>`).join('')}</div>${credit}`;
  const ps = $$('p', box);
  let active = -1, userScroll = 0, raf;
  const sc = $('#view');
  const markUser = () => { userScroll = Date.now(); };
  sc.addEventListener('wheel', markUser, { passive: true });
  sc.addEventListener('touchmove', markUser, { passive: true });
  box.onclick = (e) => {
    const p = e.target.closest('p[data-t]'); if (!p) return;
    audio.currentTime = Number(p.dataset.t) / 1000 + 0.01;
    if (audio.paused) audio.play();
    userScroll = 0;
  };
  const loop = () => {
    if (cur()?.id === t.id) {
      const now = audio.currentTime * 1000 + 150;
      let i = active;
      if (i < 0 || i >= lines.length || lines[i][0] > now) i = -1;
      while (i + 1 < lines.length && lines[i + 1][0] <= now) i++;
      if (i !== active) {
        ps[active]?.classList.remove('on');
        ps.forEach((p, k) => p.classList.toggle('past', k < i));
        active = i;
        if (i >= 0) {
          ps[i].classList.add('on');
          if (Date.now() - userScroll > 4000) ps[i].scrollIntoView({ block: 'center', behavior: 'smooth' });
        }
      }
    }
    raf = requestAnimationFrame(loop);
  };
  loop();
  onLeave(() => { cancelAnimationFrame(raf); sc.removeEventListener('wheel', markUser); sc.removeEventListener('touchmove', markUser); });
}

// ---------------------------------------------------------------- karaoke page
// Karaoke files are named like "CB20382-01 - Dixie Chicks, The - Tortured, Tangled Hearts (Vocals)":
// strip the disc code, work out which part is the artist, and turn "Twain, Shania" into "Shania Twain".
const kNames = new Map();
let kArtistKeys = null;
function karaokeName(t) {
  let n = kNames.get(t.id);
  if (n) return n;
  if (!kArtistKeys) kArtistKeys = new Set([...L.artists.values()].filter((a) => a.tracks > 3).map((a) => artistKey(a.name)));
  // "Twain, Shania" -> "Shania Twain", "Dixie Chicks, The" -> "The Dixie Chicks" (short names only)
  const flip = (s) => { const m = s.match(/^([^,]+),\s*([^,]+)$/); return m && m[1].split(/\s+/).length <= 3 && m[2].split(/\s+/).length <= 3 ? `${m[2]} ${m[1]}`.trim() : s.trim(); };
  let s = String(t.title || '');
  const vocals = /\(\s*(?:with\s+)?(?:lead\s+)?vocals?\s*\)/i.test(s);
  s = s.replace(/\(\s*(?:with\s+)?(?:lead\s+)?vocals?\s*\)/ig, '').replace(/_/g, "'").trim();
  const coded = /^(?:[A-Z]{1,6}[a-z]?[- ]?|[A-Za-z]{2,6})\d{2,6}[a-z]?(?:[-_ ]\d{1,3}){0,3}\b/.test(s);
  s = s.replace(/^(?:[A-Z]{1,6}[a-z]?[- ]?|[A-Za-z]{2,6})\d{2,6}[a-z]?(?:[-_ ]\d{1,3}){0,3}\s*(?:-\s*)?/, '');
  let parts = s.split(/\s+-\s+/).map((x) => x.trim()).filter(Boolean);
  if (parts.length < 2 && coded && (s.match(/-/g) || []).length === 1) parts = s.split('-').map((x) => x.trim()).filter(Boolean);
  const tagArtist = t.artist && t.artist !== 'Unknown Artist' ? t.artist : '';
  if (parts.length >= 2) {
    let [a, ...rest] = parts;
    let title = rest.join(' - ');
    const swap = (rest.length === 1 && /,/.test(rest[0]) && !/,/.test(a)) || (kArtistKeys.has(artistKey(flip(rest[0]))) && !kArtistKeys.has(artistKey(flip(a))));
    if (swap) [a, title] = [rest[0], a];
    n = { artist: flip(a), title, vocals };
  } else n = { artist: tagArtist ? flip(tagArtist) : '', title: s || t.title, vocals };
  if (!n.title || /^[\W\d_]*$/.test(n.title)) n.title = String(t.title || 'Untitled');
  if (!n.artist) n.artist = 'Karaoke';
  n._s = norm(`${n.title} ${n.artist}`);
  kNames.set(t.id, n);
  return n;
}

let kState = { q: '', vocals: false, sort: 'artist' };
function renderKaraoke(el) {
  const all = [...(L.karaoke || [])].map((id) => L.tracks.get(id)).filter(Boolean);
  el.innerHTML = `<div class="page karaoke">
    <h1>Karaoke</h1>
    ${all.length ? `<p class="hint">${all.length.toLocaleString()} karaoke songs with on-screen lyrics. Pick one to sing along: the words appear in time with the music.
      You can also open the karaoke screen for any of these from the player with the speech-bubble button or the L key.</p>
    <div class="k-tools">
      <input class="field" id="k-q" type="search" placeholder="Search songs or artists" value="${esc(kState.q)}" autocomplete="off">
      <label class="chk"><input type="checkbox" id="k-vocals" ${kState.vocals ? 'checked' : ''}> Include versions with the singer's voice</label>
      <select class="field" id="k-sort"><option value="artist">Sort by artist</option><option value="title">Sort by song</option></select>
      <button class="pill-btn" id="k-shuffle">${ICON.shuffle} Shuffle</button>
    </div>
    <div id="k-list"></div>` : `<div class="empty"><h2>No karaoke songs found</h2><p>Karaoke songs are MP3 files with a matching .cdg graphics file next to them (the same name).
      Add them to the NAS and rescan.</p></div>`}
  </div>`;
  if (!all.length) return;
  $('#k-sort', el).value = kState.sort;
  const list = () => {
    const q = norm(kState.q).trim().split(/\s+/).filter(Boolean);
    return all.filter((t) => { const n = karaokeName(t); return (kState.vocals || !n.vocals) && q.every((w) => n._s.includes(w)); })
      .sort((a, b) => {
        const x = karaokeName(a), y = karaokeName(b);
        return kState.sort === 'title' ? x.title.localeCompare(y.title) || sortName(x.artist).localeCompare(sortName(y.artist))
          : sortName(x.artist).localeCompare(sortName(y.artist)) || x.title.localeCompare(y.title);
      });
  };
  let shown = [];
  const draw = () => {
    shown = list();
    const max = 400;
    $('#k-list', el).innerHTML = shown.length ? `<div class="k-rows">${shown.slice(0, max).map((t, i) => {
      const n = karaokeName(t), on = likedSet.has(t.id);
      return `<div class="k-row ${cur()?.id === t.id ? 'playing' : ''}" data-i="${i}" data-id="${t.id}">
        <button class="k-play" title="Sing">${ICON.play}</button>
        <div class="k-t"><div class="t">${esc(n.title)}${n.vocals ? ' <span class="k-tag">with vocals</span>' : ''}</div><div class="s">${esc(n.artist)}</div></div>
        <button class="icon-btn like-btn ${on ? 'on' : ''}" title="${on ? 'Remove from Favorites' : 'Add to Favorites'}">${on ? ICON.heartOn : ICON.heart}</button>
        <span class="k-d">${fmt(t.duration)}</span></div>`;
    }).join('')}</div>${shown.length > max ? `<p class="hint">Showing ${max} of ${shown.length.toLocaleString()}. Search to narrow it down.</p>` : ''}`
      : '<p class="hint">No karaoke songs match.</p>';
  };
  draw();
  let tm;
  $('#k-q', el).oninput = (e) => { kState.q = e.target.value; clearTimeout(tm); tm = setTimeout(draw, 150); };
  $('#k-vocals', el).onchange = (e) => { kState.vocals = e.target.checked; draw(); };
  $('#k-sort', el).onchange = (e) => { kState.sort = e.target.value; draw(); };
  const sing = (ids, i) => { lyricsMode = 'auto'; playList(ids, i, { type: 'karaoke', id: 'all' }); go('#/lyrics'); };
  $('#k-shuffle', el).onclick = () => { const ids = shuffleArr(shown.map((t) => t.id)); if (ids.length) sing(ids, 0); };
  $('#k-list', el).onclick = (e) => {
    const row = e.target.closest('.k-row'); if (!row) return;
    if (e.target.closest('.like-btn')) return toggleLike(row.dataset.id);
    sing(shown.map((t) => t.id), +row.dataset.i);
  };
}
