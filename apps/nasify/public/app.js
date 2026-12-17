'use strict';
/* Nasify front end — vanilla JS, hash routing. All URLs are relative so the app
   works at any path prefix (e.g. https://example.com/music/). */

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const fmtLong = (s) => { const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return h ? `${h} hr ${m} min` : `${m} min`; };
const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
// Same as server.js: "AC/DC", "AC-DC" and "ACDC" are one artist.
const artistKey = (s) => { const n = norm(s).trim(); return n.replace(/[^\p{L}\p{N}]/gu, '') || n; };
const shuffleArr = (a) => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

const ICON = {
  play: '<svg viewBox="0 0 24 24"><path d="M7 4.5v15a.5.5 0 0 0 .76.43l12.5-7.5a.5.5 0 0 0 0-.86L7.76 4.07A.5.5 0 0 0 7 4.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>',
  note: '<svg viewBox="0 0 24 24"><path d="M9 17.5V6l11-2.5v11.8a3 3 0 1 1-2-2.83V6.1l-7 1.6v9.8A3 3 0 1 1 9 17.5z"/></svg>',
  person: '<svg viewBox="0 0 24 24"><path d="M12 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10zm0 2c-4.4 0-9 2.2-9 5v3h18v-3c0-2.8-4.6-5-9-5z"/></svg>',
  heart: '<svg viewBox="0 0 24 24"><path d="M12 20.7 10.6 19.4C5.4 14.7 2 11.6 2 7.9 2 4.9 4.4 2.5 7.4 2.5c1.7 0 3.4.8 4.6 2.1 1.2-1.3 2.9-2.1 4.6-2.1 3 0 5.4 2.4 5.4 5.4 0 3.7-3.4 6.8-8.6 11.5z" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>',
  heartOn: '<svg viewBox="0 0 24 24"><path d="M12 20.7 10.6 19.4C5.4 14.7 2 11.6 2 7.9 2 4.9 4.4 2.5 7.4 2.5c1.7 0 3.4.8 4.6 2.1 1.2-1.3 2.9-2.1 4.6-2.1 3 0 5.4 2.4 5.4 5.4 0 3.7-3.4 6.8-8.6 11.5z"/></svg>',
  dots: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
  clock: '<svg viewBox="0 0 24 24" style="width:16px;height:16px"><path d="M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20zm0 2a8 8 0 1 0 0 16 8 8 0 0 0 0-16zm1 3v4.6l3.2 3.2-1.4 1.4L11 12.4V7z"/></svg>',
  shuffle: '<svg viewBox="0 0 24 24"><path d="M17 2l4 4-4 4V7h-2.6l-3.1 4 3.1 4H17v-3l4 4-4 4v-3h-3.6L10 14.6 6.6 19H3v-2h2.6l3.1-4-3.1-4H3V7h3.6L10 11.4 13.4 7H17z"/></svg>',
  vol: '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>',
  mute: '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9zm18.4 6.6L19.8 17 17 14.2 14.2 17l-1.4-1.4 2.8-2.8-2.8-2.8 1.4-1.4L17 11.4l2.8-2.8 1.4 1.4-2.8 2.8z"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M6.4 5 12 10.6 17.6 5 19 6.4 13.4 12l5.6 5.6-1.4 1.4-5.6-5.6L6.4 19 5 17.6l5.6-5.6L5 6.4z"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M9 3h6l1 2h4v2H4V5h4zm-3 6h12l-1 12H7zm4 2v8h1.5v-8zm3 0v8H14v-8z"/></svg>',
  sparkle: '<svg viewBox="0 0 24 24"><path d="M12 2l1.8 5.2L19 9l-5.2 1.8L12 16l-1.8-5.2L5 9l5.2-1.8zm6 11 .9 2.6 2.6.9-2.6.9L18 20l-.9-2.6-2.6-.9 2.6-.9zM5 14l.7 1.8 1.8.7-1.8.7L5 19l-.7-1.8-1.8-.7 1.8-.7z"/></svg>',
  list: '<svg viewBox="0 0 24 24"><path d="M3 5h14v2H3zm0 6h14v2H3zm0 6h8v2H3zm12-1.5V21l5-2.75z"/></svg>',
};

// ------------------------------------------------------------------ data
const L = { tracks: new Map(), albums: new Map(), artists: new Map(), list: [], albumList: [], artistList: [], etag: null };
let U = { playlists: [], liked: [], recent: [] };
let likedSet = new Set();

async function api(path, opts = {}) {
  const r = await fetch('api/' + path, {
    ...opts,
    headers: { ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(U.name ? { 'X-Nasify-User': U.name } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (r.status === 401) { location.replace('login' + location.hash); throw new Error('login required'); }
  if (r.status === 409) { location.reload(); throw new Error('account changed'); }
  if (!r.ok) throw new Error(`${r.status} ${path}`);
  return r.status === 204 ? null : r.json();
}

async function loadLibrary() {
  const r = await fetch('api/library', { headers: L.etag ? { 'If-None-Match': L.etag } : {} });
  if (r.status === 401) { location.replace('login' + location.hash); throw new Error('login required'); }
  if (r.status === 304) return false;
  const d = await r.json();
  L.etag = r.headers.get('ETag');
  L.tracks.clear(); L.albums.clear(); L.artists.clear();
  for (const a of d.albums) L.albums.set(a.id, a);
  for (const a of d.artists) L.artists.set(a.id, a);
  for (const [id, title, artist, albumId, no, disc, duration, year, folder, q] of d.tracks) {
    const al = L.albums.get(albumId);
    L.tracks.set(id, { id, title, artist: artist || al?.artist || 'Unknown Artist', albumId, album: al?.name || '', albumArtist: al?.artist, no, disc, duration, year, folder, q,
      artistId: null, _s: '' });
  }
  const artistByName = new Map(d.artists.map((a) => [artistKey(a.name), a.id]));
  for (const t of L.tracks.values()) {
    t.artistId = artistByName.get(artistKey(t.artist)) || L.albums.get(t.albumId)?.artistId;
    t._s = norm(`${t.title} ${t.artist} ${t.album}`);
  }
  for (const a of L.albums.values()) a._s = norm(`${a.name} ${a.artist}`);
  L.list = [...L.tracks.values()];
  L.karaoke = new Set(d.karaoke || []);   // songs with on-screen karaoke graphics (.cdg)
  // Copies of the same recording anywhere in the library (other rips, compilations), for the quality setting.
  L.copies = new Map();
  for (const t of L.list) { const k = copyKey(t); let c = L.copies.get(k); if (!c) L.copies.set(k, (c = [])); c.push(t); }
  // Copies an admin hid: playlists/likes that point at them get another copy of the same song.
  for (const [hid, vid] of Object.entries(d.alias || {})) if (!L.tracks.has(hid) && L.tracks.has(vid)) L.tracks.set(hid, L.tracks.get(vid));
  L.albumList = [...L.albums.values()].sort((a, b) => a.name.localeCompare(b.name));
  L.artistList = [...L.artists.values()].filter((a) => a.albums.length).sort((a, b) => sortName(a.name).localeCompare(sortName(b.name)));
  return true;
}
// ------------------------------------------------------------------ audio quality
// Each track carries "format:bits:sampleRate/100:kbps". The user's Audio quality setting decides
// which copy plays when the library has the same song (or album) more than once.
const LOSSLESS = new Set(['flac', 'alac', 'wav', 'aiff', 'ape', 'wv', 'tta', 'dsd', 'wmal']);
const FORMAT_NAMES = { flac: 'FLAC', alac: 'ALAC', wav: 'WAV', aiff: 'AIFF', ape: 'APE', wv: 'WavPack', tta: 'TTA', dsd: 'DSD', wmal: 'WMA Lossless',
  mp3: 'MP3', aac: 'AAC', vorbis: 'OGG', opus: 'Opus', wma: 'WMA', mpc: 'MPC' };
const QUALITY_OPTIONS = [
  ['best', 'Best available', 'Hi-res FLAC first, then CD-quality FLAC, then the highest-bitrate MP3.'],
  ['cd', 'CD quality', 'Prefer 16-bit FLAC; hi-res files are big and sound the same on most gear.'],
  ['mp3', 'MP3 320', 'Prefer high-bitrate MP3/AAC: much smaller files, good for phones and slow Wi-Fi.'],
  ['saver', 'Data saver', 'Prefer the smallest files.'],
];
function qInfo(t) {
  if (!t._qi) {
    const [f = '', bits = 0, sr = 0, kbps = 0] = String(t.q || '').split(':');
    const ll = LOSSLESS.has(f), b = +bits, rate = +sr * 100;
    t._qi = { f, bits: b, sr: rate, kbps: +kbps, ll, hi: ll && (b > 16 || rate > 48000) };
  }
  return t._qi;
}
const fmtRate = (sr) => (sr % 1000 ? (sr / 1000).toFixed(1) : String(sr / 1000));
function qLabel(t) {
  const q = qInfo(t), name = FORMAT_NAMES[q.f] || q.f.toUpperCase();
  if (q.ll) return q.hi ? `${name} ${q.bits || 24}/${fmtRate(q.sr)}` : name;
  if (!q.kbps) return name;
  return `${name} ${q.f === 'mp3' && q.kbps >= 315 ? 320 : q.kbps}`;
}
function qScore(t, pref = U.prefs?.quality || 'best') {
  const q = qInfo(t), k = Math.min(q.kbps || 128, 320);
  if (pref === 'cd') return q.ll ? (q.hi ? 350 : 400) : 100 + k / 4;
  if (pref === 'mp3') return !q.ll && k >= 256 ? 400 + k / 10 : !q.ll && k >= 192 ? 350 + k / 10 : q.ll ? (q.hi ? 280 : 300) : 100 + k / 4;
  if (pref === 'saver') return q.ll ? (q.hi ? 0 : 50) : k >= 96 ? 400 - k / 2 : 200 + k;
  return q.hi ? 400 + q.bits : q.ll ? 300 : 100 + k / 4;
}
// Best of several ids by the user's setting (first one wins ties).
function pickCopy(ids) {
  let best = ids[0], bs = -Infinity;
  for (const id of ids) { const t = L.tracks.get(id); if (!t) continue; const s = qScore(t); if (s > bs) { bs = s; best = id; } }
  return best;
}
// "01 - Hells Bells" and "Hells Bells" by "AC/DC" / "AC-DC" are the same song; "(Live)" is not.
const copyKey = (t) => (t._ck ??= norm(t.title).replace(/^\d+[\s.\-_)]+(?:.*? - )?/, '').replace(/[^\p{L}\p{N}]/gu, '') + '|' + artistKey(t.artist));
// The preferred copy of a track: same song, same artist, same length (±5 s, so live/edit versions differ).
function bestCopy(t) {
  const list = L.copies?.get(copyKey(t));
  if (!list || list.length < 2) return t;
  let best = t, bs = qScore(t);
  for (const c of list) { if (c !== t && Math.abs((c.duration || 0) - (t.duration || 0)) <= 5) { const s = qScore(c); if (s > bs) { bs = s; best = c; } } }
  return best;
}
const versionsOf = (t) => (L.copies?.get(copyKey(t)) || []).filter((c) => Math.abs((c.duration || 0) - (t.duration || 0)) <= 5).length;

// Albums with several copies come with editions (one per folder copy); pick one by the setting,
// unless the user chose one on the album page.
const editionChoice = new Map();
function albumEdition(a) {
  if (!a?.ed?.length) return -1;
  const chosen = editionChoice.get(a.id);
  if (chosen != null && a.ed[chosen]) return chosen;
  if (a.pin != null && a.ed[a.pin]) return a.pin;   // the admin's default copy
  const most = Math.max(...a.ed.map((e) => e.t.length));
  let best = 0, bs = -Infinity;
  a.ed.forEach((e, i) => {
    if (e.t.length < most * 0.75) return;   // an incomplete copy (missing a quarter or more) only wins if nothing else is close
    const s = e.t.reduce((sum, slot) => sum + qScore(L.tracks.get(pickCopy(slot)) || {}), 0) / e.t.length + (e.t.length / most) * 20;
    if (s > bs) { bs = s; best = i; }
  });
  return best;
}
function editionTracks(a, i) { return a.ed[i].t.map((slot) => pickCopy(slot)).filter((id) => L.tracks.has(id)); }
function albumTracks(a) {
  if (!a) return [];
  const i = albumEdition(a);
  return i < 0 ? a.tracks : editionTracks(a, i);
}
function qTitle(t) {
  const q = qInfo(t);
  return [qLabel(t), q.kbps ? `${q.kbps} kbps` : '', q.sr ? `${fmtRate(q.sr)} kHz` : '', q.bits ? `${q.bits}-bit` : ''].filter(Boolean).join(' · ');
}
function editionLabel(ids) {
  const n = new Map(); for (const id of ids) { const l = qLabel(L.tracks.get(id)); n.set(l, (n.get(l) || 0) + 1); }
  const top = [...n.entries()].sort((x, y) => y[1] - x[1]);
  return top.length > 1 && top[1][1] > ids.length * 0.2 ? `${top[0][0]} + ${top[1][0]}` : top[0]?.[0] || '';
}

const sortName = (n) => n.replace(/^the\s+/i, '').toLowerCase();

async function loadUser() {
  U = await api('user');
  likedSet = new Set(U.liked);
  applyAccent();
  applySound(); renderSoundBtn();
}
function applyAccent() {
  const a = U.prefs?.accent || '#1ed760';
  document.documentElement.style.setProperty('--accent', a);
  document.documentElement.style.setProperty('--accent-hover', a);
}
// Preferences live on the server so they follow the user to every device.
let prefsT, prefsPending = {};
function savePrefs(patch, now = false) {
  Object.assign(U.prefs, patch); Object.assign(prefsPending, patch);
  clearTimeout(prefsT);
  const send = () => { const body = prefsPending; prefsPending = {}; api('prefs', { method: 'PATCH', body }).catch(() => {}); };
  now ? send() : (prefsT = setTimeout(send, 1500));
}

// ------------------------------------------------------------------ art
const coverURL = (albumId) => `api/cover/${albumId}`;
function hue(id) { let h = 0; for (const c of id || 'x') h = (h * 31 + c.charCodeAt(0)) % 360; return h; }
function art(albumId, cls = '', icon = ICON.note) {
  const bg = albumId ? `style="background:linear-gradient(135deg,hsl(${hue(albumId)},35%,30%),hsl(${(hue(albumId) + 40) % 360},35%,16%))"` : '';
  const img = albumId ? `<img loading="lazy" alt="" src="${coverURL(albumId)}" onerror="this.remove()">` : '';
  return `<div class="art ${cls}" ${bg}>${icon}${img}</div>`;
}
function artistArt(artist, cls = '') {
  const albumId = artist?.albums?.[0];
  return art(albumId, cls, ICON.person);
}
function playlistArt(pl, cls = '') {
  const first = pl.tracks.map((id) => L.tracks.get(id)).find(Boolean);
  return art(first?.albumId, cls);
}
const likedArt = (cls = '') => `<div class="art liked ${cls}">${ICON.heartOn}</div>`;

// Pick a dominant-ish colour from a cover for header gradients.
const colorCache = new Map();
function coverColor(albumId) {
  if (!albumId) return Promise.resolve(null);
  if (colorCache.has(albumId)) return colorCache.get(albumId);
  const p = new Promise((res) => {
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement('canvas'); c.width = c.height = 24;
        const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0, 24, 24);
        const d = x.getImageData(0, 0, 24, 24).data;
        let r = 0, g = 0, b = 0, w = 0;
        for (let i = 0; i < d.length; i += 4) {
          const max = Math.max(d[i], d[i + 1], d[i + 2]), min = Math.min(d[i], d[i + 1], d[i + 2]);
          const wt = 1 + (max - min) / 32; // favour saturated pixels
          r += d[i] * wt; g += d[i + 1] * wt; b += d[i + 2] * wt; w += wt;
        }
        r /= w; g /= w; b /= w;
        const k = Math.min(1, 150 / Math.max(r, g, b, 1)); // keep it dark enough for white text
        res([Math.round(r * k), Math.round(g * k), Math.round(b * k)]);
      } catch { res(null); }
    };
    img.onerror = () => res(null);
    img.src = coverURL(albumId);
  });
  colorCache.set(albumId, p);
  return p;
}
async function tintHero(albumId, fallbackHue) {
  const c = await coverColor(albumId);
  const rgb = c ? `rgb(${c})` : `hsl(${fallbackHue ?? hue(albumId)},30%,35%)`;
  const dim = c ? `rgb(${c.map((v) => Math.round(v * 0.45))})` : `hsl(${fallbackHue ?? hue(albumId)},30%,16%)`;
  const v = $('#view');
  v.style.setProperty('--hero', rgb); v.style.setProperty('--hero-dim', dim);
  $('#topbar').style.setProperty('--top-bg', dim);
}

// ------------------------------------------------------------------ player
const audio = $('#audio');
const P = {
  queue: [],       // track ids in play order
  index: -1,
  original: null,  // un-shuffled order, when shuffle is on
  context: null,   // { type, id } of what's playing (album/playlist/...)
  shuffle: false,
  repeat: 'off',   // off | all | one
  manual: [],      // "Add to queue" items played before the rest
};
const cur = () => L.tracks.get(P.queue[P.index]);

const playerKey = () => `nasify.player.${U.name}`;
function playerState() {
  return { queue: P.queue.slice(0, 2000), index: P.index, original: P.original?.slice(0, 2000) || null, context: P.context,
    manual: P.manual, pos: audio.currentTime || 0, updated: Date.now() };
}
let syncT;
function savePlayer() {
  if (!U.name) return;
  const st = playerState();
  localStorage.setItem(playerKey(), JSON.stringify({ ...st, muted: audio.muted }));
  if (U.prefs.resume) { clearTimeout(syncT); syncT = setTimeout(syncPlayer, 4000); }
}
function syncPlayer(keepalive = false) {
  if (!U.prefs?.resume || !U.name) return;
  clearTimeout(syncT);
  fetch('api/player', { method: 'PUT', keepalive, headers: { 'Content-Type': 'application/json', 'X-Nasify-User': U.name }, body: JSON.stringify(playerState()) }).catch(() => {});
}
addEventListener('pagehide', () => syncPlayer(true));
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') syncPlayer(true); });

function restorePlayer() {
  try {
    const local = JSON.parse(localStorage.getItem(playerKey()) || 'null');
    const remote = U.prefs.resume ? U.player : null;
    const s = remote && (!local || (remote.updated || 0) > (local.updated || 0)) ? remote : local;
    P.shuffle = !!U.prefs.shuffle; P.repeat = U.prefs.repeat || 'off';
    audio.volume = U.prefs.volume ?? 1; audio.muted = !!local?.muted;
    if (!s || !s.queue) return;
    Object.assign(P, { queue: s.queue.filter((id) => L.tracks.has(id)), index: s.index, original: s.original, context: s.context,
      manual: (s.manual || []).filter((id) => L.tracks.has(id)) });
    if (P.index >= P.queue.length) P.index = P.queue.length - 1;
    if (cur()) { load(false); audio.addEventListener('loadedmetadata', () => { audio.currentTime = s.pos || 0; }, { once: true }); }
  } catch {}
}

function load(autoplay = true) {
  const t = cur();
  if (!t) return;
  audio.src = `api/stream/${t.id}`;
  if (autoplay) {
    audio.play().catch(() => {});
    api(`played/${t.id}`, { method: 'POST' }).then(() => { U.recent = [{ id: t.id, at: Date.now() }, ...U.recent.filter((r) => r.id !== t.id)]; U.plays[t.id] = (U.plays[t.id] || 0) + 1; }).catch(() => {});
  }
  renderNow();
  savePlayer();
}

function playList(ids, start = 0, context = null) {
  ids = ids.filter((id) => L.tracks.has(id));
  if (!ids.length) return;
  P.context = context;
  P.manual = [];
  if (P.shuffle) {
    const first = ids[start];
    P.original = ids;
    P.queue = [first, ...shuffleArr(ids.filter((_, i) => i !== start))];
    P.index = 0;
  } else {
    P.original = null; P.queue = ids; P.index = start;
  }
  load();
}
const isCtx = (type, id) => P.context?.type === type && P.context?.id === id;
function togglePlay() {
  if (!cur()) { const ids = shuffleArr(L.list.map((t) => t.id)).slice(0, 200); return playList(ids); }
  audio.paused ? audio.play() : audio.pause();
}
function next(auto = false) {
  if (auto && sleepAtSongEnd()) return;   // sleep timer set to "end of this song"
  if (auto && P.repeat === 'one') { audio.currentTime = 0; audio.play(); return; }
  if (P.manual.length) {
    P.queue.splice(P.index + 1, 0, P.manual.shift());
    if (P.original) P.original.push(P.queue[P.index + 1]);
  }
  if (P.index < P.queue.length - 1) P.index++;
  else if (P.repeat !== 'off') P.index = 0;
  else if (U.prefs.autoplay && cur()) {
    const more = similarTo(cur(), new Set(P.queue.slice(-300)));
    if (!more.length) { audio.pause(); audio.currentTime = 0; renderNow(); return; }
    P.queue.push(...more); if (P.original) P.original.push(...more);
    P.context = { type: 'autoplay', id: 'autoplay' };
    P.index++;
    if (!$('#queue-panel').hidden) renderQueue();
  }
  else { audio.pause(); audio.currentTime = 0; renderNow(); return; }
  load();
}
// "Autoplay": keep going with music like the last track — same artist, then same genre, then anything.
function similarTo(t, exclude) {
  const genre = L.albums.get(t.albumId)?.genre;
  const pick = (list, n) => shuffleArr(list.filter((x) => !exclude.has(x.id))).slice(0, n).map((x) => x.id);
  const sameArtist = pick(L.list.filter((x) => x.artistId === t.artistId), 5);
  const sameGenre = genre ? pick(L.list.filter((x) => L.albums.get(x.albumId)?.genre === genre && !sameArtist.includes(x.id)), 20) : [];
  const out = [...new Set(shuffleArr([...sameArtist, ...sameGenre]).map((id) => bestCopy(L.tracks.get(id)).id))];
  return out.length >= 5 ? out : [...out, ...pick(L.list, 25 - out.length)];
}
function prev() {
  if (audio.currentTime > 3 || P.index <= 0) { audio.currentTime = 0; return; }
  P.index--; load();
}
function setShuffle(on) {
  P.shuffle = on;
  const id = P.queue[P.index];
  if (on) {
    P.original = P.queue;
    P.queue = id ? [id, ...shuffleArr(P.queue.filter((x, i) => i !== P.index))] : shuffleArr(P.queue);
    P.index = id ? 0 : -1;
  } else if (P.original) {
    P.queue = P.original; P.original = null;
    P.index = Math.max(0, P.queue.indexOf(id));
  }
  renderControls(); savePlayer(); savePrefs({ shuffle: on }); if (!$('#queue-panel').hidden) renderQueue();
}
function addToQueue(ids) {
  P.manual.push(...ids.filter((id) => L.tracks.has(id)));
  if (!cur()) { P.queue = [P.manual.shift()]; P.index = 0; load(); }
  toast(ids.length > 1 ? `Added ${ids.length} songs to queue` : 'Added to queue');
  savePlayer(); if (!$('#queue-panel').hidden) renderQueue();
}
function playNext(ids) {
  if (!cur()) return playList(ids);
  P.queue.splice(P.index + 1, 0, ...ids);
  toast('Playing next');
  savePlayer(); if (!$('#queue-panel').hidden) renderQueue();
}

// ------------------------------------------------------------------ player UI
function renderNow() {
  const t = cur();
  $('.now-cover').innerHTML = t ? art(t.albumId) : '';
  $('.now-title').textContent = t?.title || '';
  $('.now-title').href = t ? `#/album/${t.albumId}` : '#/';
  $('.now-artist').textContent = t?.artist || '';
  $('.now-artist').href = t?.artistId ? `#/artist/${t.artistId}` : '#/';
  $('#now-like').hidden = !t;
  renderLike();
  renderLyricsBtn();
  if (route.name === 'lyrics') lyricsTrackChanged();
  $('#t-dur').textContent = fmt(t?.duration);
  document.title = t ? `${t.title} • ${t.artist}` : 'Nasify';
  if ('mediaSession' in navigator && t) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.album,
      artwork: [{ src: new URL(coverURL(t.albumId), location.href).href, sizes: '512x512' }] });
  }
  markPlaying();
}
function renderLike() {
  const t = cur(), on = t && likedSet.has(t.id);
  const b = $('#now-like');
  b.classList.toggle('on', !!on); b.innerHTML = on ? ICON.heartOn : ICON.heart;
  b.title = on ? 'Remove from Favorites' : 'Add to Favorites (F)';
}
function renderControls() {
  const playing = !audio.paused;
  $('#play-btn').innerHTML = playing ? ICON.pause : ICON.play;
  $('#play-btn').title = playing ? 'Pause' : 'Play';
  $('#shuffle-btn').classList.toggle('on', P.shuffle);
  $('#repeat-btn').classList.toggle('on', P.repeat !== 'off');
  $('#repeat-btn').classList.toggle('one-mode', P.repeat === 'one');
  $('#mute-btn').innerHTML = audio.muted || audio.volume === 0 ? ICON.mute : ICON.vol;
  setBar($('#vol'), audio.muted ? 0 : audio.volume);
  $$('.big-play[data-ctx], .card-play[data-ctx]').forEach((b) => {
    const [type, id] = b.dataset.ctx.split(':');
    const on = isCtx(type, id) && playing;
    b.innerHTML = on ? ICON.pause : ICON.play;
    b.classList.toggle('playing', on);
  });
  $$('.tr.playing').forEach((r) => r.classList.toggle('live', playing));
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
}
function markPlaying() {
  const id = P.queue[P.index];
  $$('.tr[data-id]').forEach((r) => {
    const on = r.dataset.id === id && (!r.dataset.ctx || r.dataset.ctx === `${P.context?.type}:${P.context?.id}` || !P.context);
    r.classList.toggle('playing', on);
  });
  $$('.q-item').forEach((q) => q.classList.toggle('cur', q.dataset.i == P.index));
  renderControls();
}
function setBar(bar, frac) {
  frac = Math.max(0, Math.min(1, frac || 0));
  $('.fill', bar).style.width = frac * 100 + '%';
  $('.knob', bar).style.left = frac * 100 + '%';
}
function dragBar(bar, onMove, onEnd) {
  bar.addEventListener('pointerdown', (e) => {
    bar.setPointerCapture(e.pointerId);
    bar.classList.add('drag');
    const f = (ev) => { const r = bar.getBoundingClientRect(); return Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)); };
    onMove(f(e));
    const mv = (ev) => onMove(f(ev));
    const up = (ev) => { bar.classList.remove('drag'); bar.removeEventListener('pointermove', mv); bar.removeEventListener('pointerup', up); onEnd?.(f(ev)); };
    bar.addEventListener('pointermove', mv);
    bar.addEventListener('pointerup', up);
  });
}
let seeking = false;
dragBar($('#seek'), (f) => {
  seeking = true;
  const d = audio.duration || cur()?.duration || 0;
  setBar($('#seek'), f); $('#t-cur').textContent = fmt(f * d);
}, (f) => {
  seeking = false;
  const d = audio.duration || cur()?.duration || 0;
  if (d && isFinite(d)) audio.currentTime = f * d;
});
dragBar($('#vol'), (f) => { audio.volume = f; audio.muted = false; });

audio.addEventListener('timeupdate', () => {
  if (seeking) return;
  const d = isFinite(audio.duration) && audio.duration ? audio.duration : cur()?.duration || 0;
  setBar($('#seek'), d ? audio.currentTime / d : 0);
  $('#t-cur').textContent = fmt(audio.currentTime);
  $('#t-dur').textContent = fmt(d);
});
audio.addEventListener('play', () => { renderControls(); $$('video').forEach((v) => v.pause()); });
audio.addEventListener('pause', () => { renderControls(); savePlayer(); });
audio.addEventListener('ended', () => next(true));
audio.addEventListener('volumechange', () => { renderControls(); savePlayer(); if (U.prefs && sleepVol == null && Math.abs((U.prefs.volume ?? 1) - audio.volume) > 0.001) savePrefs({ volume: Math.round(audio.volume * 100) / 100 }); });
audio.addEventListener('error', () => { if (audio.src && cur()) { toast(`Couldn't play "${cur().title}" — skipping`); setTimeout(() => next(true), 800); } });
setInterval(() => { if (!audio.paused) savePlayer(); }, 5000);

$('#play-btn').onclick = togglePlay;
$('#next-btn').onclick = () => next();
$('#prev-btn').onclick = prev;
$('#shuffle-btn').onclick = () => setShuffle(!P.shuffle);
$('#repeat-btn').onclick = () => { P.repeat = { off: 'all', all: 'one', one: 'off' }[P.repeat]; renderControls(); savePrefs({ repeat: P.repeat }); };
$('#mute-btn').onclick = () => { audio.muted = !audio.muted; if (!audio.muted && audio.volume === 0) audio.volume = .5; };
$('#now-like').onclick = () => cur() && toggleLike(cur().id);
$('.now-cover').onclick = () => cur() && go(`#/album/${cur().albumId}`);
$('#queue-btn').onclick = () => { const q = $('#queue-panel'); q.hidden = !q.hidden; $('#queue-btn').classList.toggle('on', !q.hidden); if (!q.hidden) renderQueue(); };

if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler('play', () => audio.play());
  ms.setActionHandler('pause', () => audio.pause());
  ms.setActionHandler('previoustrack', prev);
  ms.setActionHandler('nexttrack', () => next());
  try { ms.setActionHandler('seekto', (e) => { audio.currentTime = e.seekTime; }); } catch {}
}

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea, select')) return;
  if (route.name === 'video' && /^(Space|ArrowLeft|ArrowRight|KeyF|KeyM)$/.test(e.code)) return;   // the video page handles these
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.code === 'ArrowRight' && e.shiftKey) next();
  else if (e.code === 'ArrowLeft' && e.shiftKey) prev();
  else if (e.code === 'ArrowRight') audio.currentTime = Math.min((audio.duration || 0), audio.currentTime + 5);
  else if (e.code === 'ArrowLeft') audio.currentTime = Math.max(0, audio.currentTime - 5);
  else if (e.code === 'ArrowUp') { e.preventDefault(); audio.volume = Math.min(1, audio.volume + .1); }
  else if (e.code === 'ArrowDown') { e.preventDefault(); audio.volume = Math.max(0, audio.volume - .1); }
  else if (e.code === 'KeyF' && !e.ctrlKey && !e.metaKey && !e.altKey) { if (cur()) toggleLike(cur().id); }
  else if (e.code === 'KeyL' && !e.ctrlKey && !e.metaKey && !e.altKey) toggleLyricsView();
  else if (e.key === '/' ) { e.preventDefault(); go('#/search'); setTimeout(() => $('#search-input').focus(), 0); }
});

function renderQueue() {
  const q = $('#queue-panel');
  const t = cur();
  const upcoming = P.queue.slice(P.index + 1, P.index + 101);
  const item = (id, i, extra = '') => {
    const x = L.tracks.get(id); if (!x) return '';
    return `<div class="q-item ${i === P.index ? 'cur' : ''}" data-i="${i}" ${extra}>${art(x.albumId)}<div><div class="t">${esc(x.title)}</div><div class="s">${esc(x.artist)}</div></div></div>`;
  };
  q.innerHTML = `<h3>Queue <button class="icon-btn" data-close title="Close">${ICON.close}</button></h3>
    ${t ? `<h4>Now playing</h4>${item(t.id, P.index)}` : '<div class="empty">Nothing playing</div>'}
    ${P.manual.length ? `<h4>Next in queue</h4>${P.manual.map((id, k) => item(id, -1, `data-m="${k}"`)).join('')}` : ''}
    ${upcoming.length ? `<h4>Next up</h4>${upcoming.map((id, k) => item(id, P.index + 1 + k)).join('')}` : ''}`;
  q.onclick = (e) => {
    if (e.target.closest('[data-close]')) { q.hidden = true; $('#queue-btn').classList.remove('on'); return; }
    const it = e.target.closest('.q-item'); if (!it) return;
    if (it.dataset.m != null) { const [id] = P.manual.splice(+it.dataset.m, 1); P.queue.splice(P.index + 1, 0, id); P.index++; load(); }
    else if (+it.dataset.i !== P.index) { P.index = +it.dataset.i; load(); }
    renderQueue();
  };
}

// ------------------------------------------------------------------ likes & playlists
async function toggleLike(id) {
  const on = !likedSet.has(id);
  on ? likedSet.add(id) : likedSet.delete(id);
  U.liked = on ? [id, ...U.liked.filter((x) => x !== id)] : U.liked.filter((x) => x !== id);
  renderLike();
  $$(`.tr[data-id="${id}"] .like-btn, .k-row[data-id="${id}"] .like-btn, #lyr-page[data-id="${id}"] #lyr-like`).forEach((b) => { b.classList.toggle('on', on); b.innerHTML = on ? ICON.heartOn : ICON.heart; });
  toast(on ? 'Added to Favorites' : 'Removed from Favorites');
  renderSide();
  try { await api(`liked/${id}`, { method: on ? 'PUT' : 'DELETE' }); } catch { toast('Could not save — is the server up?'); }
  if (route.name === 'liked') render();
}
async function createPlaylist(tracks = [], name) {
  const pl = await api('playlists', { method: 'POST', body: { name: name || `My Playlist #${U.playlists.length + 1}`, tracks } });
  U.playlists.unshift(pl);
  renderSide();
  return pl;
}
async function addToPlaylist(plId, ids) {
  const pl = await api(`playlists/${plId}`, { method: 'PATCH', body: { add: ids } });
  Object.assign(U.playlists.find((p) => p.id === plId), pl);
  toast(`Added to ${pl.name}`);
  renderSide();
  if (route.name === 'playlist' && route.id === plId) render();
}
async function setPlaylistTracks(plId, tracks) {
  const pl = await api(`playlists/${plId}`, { method: 'PATCH', body: { tracks } });
  Object.assign(U.playlists.find((p) => p.id === plId), pl);
  renderSide();
}

// ------------------------------------------------------------------ context menu
function menu(x, y, items) {
  const m = $('#menu');
  m.innerHTML = items.map((it, i) => it === '-' ? '<hr>' : it.label ? `<div class="label">${esc(it.label)}</div>` : `<button data-i="${i}">${esc(it.text)}</button>`).join('');
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 8) + 'px';
  m.style.top = Math.min(y, innerHeight - r.height - 8) + 'px';
  m.onclick = (e) => { const b = e.target.closest('button'); if (!b) return; m.hidden = true; items[+b.dataset.i].fn(); };
}
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#menu')) $('#menu').hidden = true; });
document.addEventListener('scroll', () => { $('#menu').hidden = true; }, true);

function playlistSubmenu(x, y, ids) {
  menu(x, y, [
    { text: '+ New playlist', fn: async () => { const pl = await createPlaylist(ids); toast(`Added to ${pl.name}`); } },
    ...(U.playlists.length ? ['-'] : []),
    ...U.playlists.map((p) => ({ text: p.name, fn: () => addToPlaylist(p.id, ids) })),
  ]);
}
function trackMenu(x, y, id, ctx) {
  const t = L.tracks.get(id); if (!t) return;
  const items = [
    { text: 'Add to queue', fn: () => addToQueue([id]) },
    { text: 'Play next', fn: () => playNext([id]) },
    '-',
    { text: 'Add to playlist…', fn: () => playlistSubmenu(x, y, [id]) },
    { text: likedSet.has(id) ? 'Remove from Favorites' : 'Add to Favorites (F)', fn: () => toggleLike(id) },
  ];
  if (ctx?.type === 'mix') items.push({ text: 'Remove from this list', fn: () => removeFromMix(id) });
  if (ctx?.type === 'playlist') {
    items.push({ text: 'Remove from this playlist', fn: async () => {
      const pl = U.playlists.find((p) => p.id === ctx.id);
      await setPlaylistTracks(pl.id, pl.tracks.filter((x) => x !== id)); render();
    } });
  }
  items.push('-');
  if (t.artistId) items.push({ text: 'Go to artist', fn: () => go(`#/artist/${t.artistId}`) });
  items.push({ text: 'Go to album', fn: () => go(`#/album/${t.albumId}`) });
  menu(x, y, items);
}
function collectionMenu(x, y, ids, extra = []) {
  menu(x, y, [
    { text: 'Add to queue', fn: () => addToQueue(ids) },
    { text: 'Play next', fn: () => playNext(ids) },
    { text: 'Add to playlist…', fn: () => playlistSubmenu(x, y, ids) },
    ...extra,
  ]);
}

let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 2500);
}

// ------------------------------------------------------------------ track list rendering
function trackTable(ids, { ctx = null, showAlbum = true, showArt = true, numbering = 'index', discs = false, versions = null } = {}) {
  const ctxKey = ctx ? `${ctx.type}:${ctx.id}` : '';
  let lastDisc = null;
  const multiDisc = discs && new Set(ids.map((id) => L.tracks.get(id)?.disc)).size > 1;
  const rows = ids.map((id, i) => {
    const t = L.tracks.get(id); if (!t) return '';
    let head = '';
    if (multiDisc && t.disc !== lastDisc) { lastDisc = t.disc; head = `<div class="disc-head">Disc ${t.disc}</div>`; }
    const n = numbering === 'track' ? (t.no || i + 1) : i + 1;
    const liked = likedSet.has(id);
    return `${head}<div class="tr" data-id="${id}" data-i="${i}" data-ctx="${ctxKey}">
      <div class="n"><span class="num">${n}</span><span class="eq"><i></i><i></i><i></i></span><span class="play-ico">${ICON.play}</span></div>
      <div class="title">${showArt ? art(t.albumId) : ''}<div><div class="tt">${esc(t.title)}</div>
        <div class="ta"><span class="qb" title="${esc(qTitle(t))}">${esc(qLabel(t))}</span>${versions?.get(id) > 1 ? `<span class="qb ghost" title="Your library has ${versions.get(id)} copies of this song; this one is picked by your Audio quality setting">${versions.get(id)} versions</span>` : ''}${t.artistId ? `<a href="#/artist/${t.artistId}">${esc(t.artist)}</a>` : esc(t.artist)}</div></div></div>
      ${showAlbum ? `<div class="alb"><a href="#/album/${t.albumId}">${esc(t.album)}</a></div>` : ''}
      <button class="icon-btn like-btn ${liked ? 'on' : ''}" title="Add to Favorites">${liked ? ICON.heartOn : ICON.heart}</button>
      <div class="dur">${fmt(t.duration)}</div></div>`;
  }).join('');
  return `<div class="tracks ${showAlbum ? '' : 'no-album'}" data-ctx="${ctxKey}">
    <div class="tr head"><div class="n">#</div><div>Title</div>${showAlbum ? '<div>Album</div>' : ''}<div></div><div class="dur">${ICON.clock}</div></div>
    ${rows}</div>`;
}
// One delegated handler for every track table.
function wireTracks(root, getIds, ctx) {
  root.addEventListener('click', (e) => {
    const row = e.target.closest('.tr[data-id]'); if (!row || e.target.closest('a')) return;
    if (e.target.closest('.like-btn')) return toggleLike(row.dataset.id);
    $$('.tr.sel', root).forEach((r) => r.classList.remove('sel')); row.classList.add('sel');
    if (e.target.closest('.n')) playList(getIds(), +row.dataset.i, ctx);
  });
  root.addEventListener('dblclick', (e) => {
    const row = e.target.closest('.tr[data-id]'); if (!row || e.target.closest('a, button')) return;
    playList(getIds(), +row.dataset.i, ctx);
  });
  root.addEventListener('contextmenu', (e) => {
    const row = e.target.closest('.tr[data-id]'); if (!row) return;
    e.preventDefault(); trackMenu(e.clientX, e.clientY, row.dataset.id, ctx);
  });
}

// cards
function albumCard(a, sub) {
  return `<div class="card" data-href="#/album/${a.id}" data-album="${a.id}"><div class="art-wrap">${art(a.id)}
    <button class="card-play" data-ctx="album:${a.id}" title="Play">${ICON.play}</button></div>
    <div class="t">${esc(a.name)}</div><div class="s">${esc(sub ?? `${a.year ? a.year + ' • ' : ''}${a.artist}`)}</div></div>`;
}
function artistCard(r) {
  return `<div class="card round" data-href="#/artist/${r.id}" data-artist="${r.id}"><div class="art-wrap">${artistArt(r)}
    <button class="card-play" data-ctx="artist:${r.id}" title="Play">${ICON.play}</button></div>
    <div class="t">${esc(r.name)}</div><div class="s">Artist</div></div>`;
}
function playlistCard(p) {
  return `<div class="card" data-href="#/playlist/${p.id}"><div class="art-wrap">${playlistArt(p)}
    <button class="card-play" data-ctx="playlist:${p.id}" title="Play">${ICON.play}</button></div>
    <div class="t">${esc(p.name)}</div><div class="s">Playlist • ${p.tracks.length} songs</div></div>`;
}
const albumIds = (id) => albumTracks(L.albums.get(id));
// Playing an artist plays their hits; "Play albums" on the artist page plays the discography in order.
const artistIds = (id) => artistHits(L.artists.get(id), 30);
const discographyIds = (id) => (L.artists.get(id)?.albums || []).map((a) => L.albums.get(a)).filter(Boolean)
  .sort((a, b) => (a.year || 9999) - (b.year || 9999)).flatMap((a) => albumTracks(a));
// An artist's best-known songs: your plays first, then how many compilations/lists each song is on.
// One copy per song, the one your Audio quality setting prefers.
function artistHits(r, n = 10) {
  if (!r) return [];
  const I = mixIndex();
  const albums = new Set(r.albums);
  const plays = U.plays || {};
  const best = new Map();   // copy key -> [score, track]
  for (const t of L.list) {
    if (t.artistId !== r.id && !albums.has(t.albumId)) continue;
    if (t._skip) continue;
    const k = copyKey(t);
    const p = (L.copies.get(k) || []).reduce((s, c) => s + (plays[c.id] || 0), 0);
    const s = p * 3 + popularity(I, t) * 4 - (t._v ? 2 : 0) + (t.year && L.albums.get(t.albumId)?.artistId === r.id ? 0.2 : 0);
    const cur = best.get(k);
    if (!cur || s > cur[0]) best.set(k, [s, t]);
  }
  return [...best.values()].sort((x, y) => y[0] - x[0]).slice(0, n).map(([, t]) => bestCopy(t).id);
}
const playlistIds = (id) => U.playlists.find((p) => p.id === id)?.tracks || [];
const ctxIds = (type, id) => type === 'album' ? albumIds(id) : type === 'artist' ? artistIds(id) : type === 'playlist' ? playlistIds(id) : type === 'liked' ? U.liked : type === 'mix' ? (MIX?.ids || []) : type === 'discography' ? discographyIds(id) : [];

// Global handler for cards & play buttons.
document.addEventListener('click', (e) => {
  const play = e.target.closest('[data-ctx].card-play, [data-ctx].big-play');
  if (play) {
    e.stopPropagation();
    const [type, id] = play.dataset.ctx.split(':');
    if (isCtx(type, id) && cur()) return togglePlay();
    return playList(ctxIds(type, id), 0, { type, id });
  }
  const card = e.target.closest('[data-href]');
  if (card && !e.target.closest('a, button')) go(card.dataset.href);
});
document.addEventListener('contextmenu', (e) => {
  const card = e.target.closest('.card, .quick-item, .side-item');
  if (!card) return;
  const ctx = card.querySelector('[data-ctx]')?.dataset.ctx || card.dataset.ctx;
  if (!ctx) return;
  e.preventDefault();
  const [type, id] = ctx.split(':');
  const extra = [];
  if (type === 'album') { const a = L.albums.get(id); extra.push('-', { text: 'Go to artist', fn: () => go(`#/artist/${a.artistId}`) }); }
  if (type === 'playlist') extra.push('-', { text: 'Rename', fn: () => renamePlaylist(id) }, { text: 'Delete', fn: () => deletePlaylist(id) });
  collectionMenu(e.clientX, e.clientY, ctxIds(type, id), extra);
});

async function renamePlaylist(id) {
  const pl = U.playlists.find((p) => p.id === id);
  const name = prompt('Playlist name', pl.name);
  if (!name?.trim()) return;
  Object.assign(pl, await api(`playlists/${id}`, { method: 'PATCH', body: { name: name.trim() } }));
  renderSide(); if (route.id === id) render();
}
async function deletePlaylist(id) {
  const pl = U.playlists.find((p) => p.id === id);
  if (!confirm(`Delete the playlist "${pl.name}"? This can't be undone (the songs stay on your NAS).`)) return;
  toast(`Deleted "${pl.name}"`);
  await api(`playlists/${id}`, { method: 'DELETE' });
  U.playlists = U.playlists.filter((p) => p.id !== id);
  renderSide();
  if (route.id === id) go('#/library');
}

// ------------------------------------------------------------------ sidebar
function renderSide() {
  const h = location.hash;
  $('#side-list').innerHTML = `
    <div class="side-item ${h === '#/liked' ? 'active' : ''}" data-href="#/liked" data-ctx="liked:liked">${likedArt()}<div><div class="t">Favorites</div><div class="s">Playlist • ${U.liked.length} songs</div></div></div>
    ${U.playlists.map((p) => `<div class="side-item ${h === '#/playlist/' + p.id ? 'active' : ''}" data-href="#/playlist/${p.id}" data-ctx="playlist:${p.id}">${playlistArt(p)}<div><div class="t">${esc(p.name)}</div><div class="s">Playlist • ${p.tracks.length} songs</div></div></div>`).join('')}
    ${recentAlbums(8).map((a) => `<div class="side-item ${h === '#/album/' + a.id ? 'active' : ''}" data-href="#/album/${a.id}" data-ctx="album:${a.id}">${art(a.id)}<div><div class="t">${esc(a.name)}</div><div class="s">Album • ${esc(a.artist)}</div></div></div>`).join('')}`;
}
$('#new-playlist').onclick = async () => { const pl = await createPlaylist(); go(`#/playlist/${pl.id}`); };

function recentAlbums(n) {
  const seen = new Set(), out = [];
  for (const r of U.recent) {
    const t = L.tracks.get(r.id); if (!t || seen.has(t.albumId)) continue;
    seen.add(t.albumId); out.push(L.albums.get(t.albumId));
    if (out.length >= n) break;
  }
  return out.filter(Boolean);
}

// ------------------------------------------------------------------ router
let route = { name: 'home' };
function go(h) { if (location.hash === h) render(); else location.hash = h; }
function parseRoute() {
  const [p, q] = location.hash.replace(/^#\/?/, '').split('?');
  const [name, id] = p.split('/');
  return { name: name || 'home', id: id ? decodeURIComponent(id) : null, q: new URLSearchParams(q || '') };
}
window.addEventListener('hashchange', () => { render(); $('#view').scrollTop = 0; });

const view = $('#view');
view.addEventListener('scroll', () => $('#topbar').classList.toggle('solid', view.scrollTop > 40));

// Pages that hold resources (a playing video, an animation loop) register a cleanup for when you leave them.
let leaveFns = [];
const onLeave = (fn) => leaveFns.push(fn);
function runLeave() { const f = leaveFns; leaveFns = []; f.forEach((fn) => { try { fn(); } catch {} }); }
function render() {
  route = parseRoute();
  renderLyricsBtn();
  $$('.nav-link').forEach((a) => a.classList.toggle('active', a.dataset.nav === route.name));
  $('#search-box').hidden = route.name !== 'search';
  view.style.removeProperty('--hero'); view.style.removeProperty('--hero-dim');
  $('#topbar').style.removeProperty('--top-bg');
  $('#topbar').classList.toggle('solid', view.scrollTop > 40);
  const fn = { home: renderHome, search: renderSearch, library: renderLibrary, album: renderAlbum, artist: renderArtist,
    playlist: renderPlaylist, liked: renderLiked, settings: renderSettings, make: renderMake, admin: renderAdmin,
    lyrics: renderLyrics, karaoke: renderKaraoke, videos: renderVideos, video: renderVideo }[route.name] || renderHome;
  runLeave();
  view.replaceChildren();
  fn(view);
  renderSide();
  markPlaying();
}

// ------------------------------------------------------------------ pages
function emptyLibrary(el) {
  el.innerHTML = `<div class="page"><div class="empty"><h2>No music found yet</h2>
    <p id="empty-status">The server is scanning your NAS. This page updates as music is found.</p></div></div>`;
}

function renderHome(el) {
  if (!L.list.length) return emptyLibrary(el);
  const h = new Date().getHours();
  const greet = h < 5 ? 'Good evening' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
  const recent = recentAlbums(12);
  const quick = [{ liked: true }, ...U.playlists.slice(0, 3).map((p) => ({ pl: p })), ...recent.slice(0, 8)].slice(0, 8);
  const added = [...L.albums.values()].sort((a, b) => b.added - a.added).slice(0, 14);
  const discover = shuffleArr(L.albumList).slice(0, 14);
  const artists = shuffleArr(L.artistList).slice(0, 14);
  const top = topFromPlays();
  el.innerHTML = `<div class="page">
    <div class="greeting">${greet}${U.name ? `, ${esc(U.name)}` : ''}</div>
    <div class="quick">${quick.map((q) => q.liked
      ? `<div class="quick-item" data-href="#/liked">${likedArt()}<div class="t">Favorites</div><button class="card-play" data-ctx="liked:liked">${ICON.play}</button></div>`
      : q.pl ? `<div class="quick-item" data-href="#/playlist/${q.pl.id}">${playlistArt(q.pl)}<div class="t">${esc(q.pl.name)}</div><button class="card-play" data-ctx="playlist:${q.pl.id}">${ICON.play}</button></div>`
      : `<div class="quick-item" data-href="#/album/${q.id}">${art(q.id)}<div class="t">${esc(q.name)}</div><button class="card-play" data-ctx="album:${q.id}">${ICON.play}</button></div>`).join('')}</div>
    ${recent.length ? shelf('Recently played', recent.map((a) => albumCard(a)).join('')) : ''}
    ${top.albums.length >= 3 ? shelf('Your most played', top.albums.map((a) => albumCard(a)).join('')) : ''}
    ${top.artists.length >= 3 ? shelf('Your top artists', top.artists.map(artistCard).join('')) : ''}
    ${shelf('Recently added', added.map((a) => albumCard(a)).join(''), '#/library?tab=albums&sort=added')}
    ${shelf('Discover from your NAS', discover.map((a) => albumCard(a)).join(''))}
    ${shelf('Artists', artists.map(artistCard).join(''), '#/library?tab=artists')}
  </div>`;
  fitShelves(el);
}
function topFromPlays() {
  const alb = new Map(), art = new Map();
  for (const [id, n] of Object.entries(U.plays || {})) {
    const t = L.tracks.get(id); if (!t) continue;
    alb.set(t.albumId, (alb.get(t.albumId) || 0) + n);
    const aa = L.albums.get(t.albumId)?.artistId;
    if (aa && L.artists.get(aa)?.albums.length) art.set(aa, (art.get(aa) || 0) + n);
  }
  const top = (m, src) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k]) => src.get(k)).filter(Boolean);
  return { albums: top(alb, L.albums), artists: top(art, L.artists) };
}
function shelf(title, cards, more) {
  return `<section class="shelf"><div class="shelf-head"><h2>${esc(title)}</h2>${more ? `<a href="${more}">Show all</a>` : ''}</div><div class="cards row">${cards}</div></section>`;
}
// Show only one row of cards per shelf, like the real thing.
function fitShelves(el) {
  $$('.cards.row', el).forEach((c) => {
    const per = getComputedStyle(c).gridTemplateColumns.split(' ').length || 2;
    [...c.children].forEach((k, i) => { k.style.display = i < per ? '' : 'none'; });
    c.style.gridTemplateRows = 'auto'; c.style.gridAutoRows = '0';
  });
}
let resizeT; addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => fitShelves(view), 100); });

// ---- search
const searchInput = $('#search-input');
let searchT;
searchInput.addEventListener('input', () => {
  clearTimeout(searchT);
  searchT = setTimeout(() => {
    const q = searchInput.value.trim();
    history.replaceState(null, '', q ? `#/search?q=${encodeURIComponent(q)}` : '#/search');
    render();
  }, 150);
});
function renderSearch(el) {
  const q = route.q.get('q') || '';
  if (searchInput.value.trim() !== q) searchInput.value = q;
  if (document.activeElement !== searchInput && !q) setTimeout(() => searchInput.focus(), 0);
  if (!q) {
    const genres = new Map();
    for (const a of L.albums.values()) if (a.genre) { const k = a.genre.trim(); if (!genres.has(k)) genres.set(k, []); genres.get(k).push(a); }
    const list = [...genres.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 40);
    el.innerHTML = `<div class="page"><h2 class="sec">Browse all</h2>
      ${list.length ? `<div class="genres">${list.map(([g, as]) => `<div class="genre" data-href="#/search?q=${encodeURIComponent(g)}&genre=1" style="background:hsl(${hue(g)},55%,38%)">${esc(g)}${art(as[0].id)}</div>`).join('')}</div>`
        : '<div class="empty">Start typing to search your library.</div>'}</div>`;
    return;
  }
  const terms = norm(q).split(/\s+/).filter(Boolean);
  const match = (s) => terms.every((t) => s.includes(t));
  let tracks, albums, artists;
  if (route.q.get('genre')) {
    albums = L.albumList.filter((a) => (a.genre || '').trim() === q);
    tracks = albums.flatMap((a) => a.tracks).slice(0, 50);
    artists = [...new Set(albums.map((a) => a.artistId))].map((id) => L.artists.get(id)).filter(Boolean);
  } else {
    // One row per song: the copy your Audio quality setting prefers, with "N versions" when there are more.
    const seen = new Set(); tracks = [];
    for (const t of L.list) {
      if (!match(t._s)) continue;
      const k = copyKey(t); if (seen.has(k)) continue; seen.add(k);
      tracks.push(bestCopy(t).id);
      if (tracks.length >= 200) break;
    }
    albums = L.albumList.filter((a) => match(a._s));
    artists = L.artistList.filter((a) => match(norm(a.name)));
  }
  const nq = norm(q);
  const score = (s) => (norm(s) === nq ? 0 : norm(s).startsWith(nq) ? 1 : 2);
  artists.sort((a, b) => score(a.name) - score(b.name)); albums.sort((a, b) => score(a.name) - score(b.name));
  if (!tracks.length && !albums.length && !artists.length) {
    el.innerHTML = `<div class="page"><div class="empty"><h2>No results found for "${esc(q)}"</h2><p>Please check spelling or try different keywords.</p></div></div>`;
    return;
  }
  let top = null;
  if (artists[0] && score(artists[0].name) <= (albums[0] ? score(albums[0].name) : 9)) top = { kind: 'artist', a: artists[0] };
  else if (albums[0]) top = { kind: 'album', a: albums[0] };
  else if (tracks[0]) top = { kind: 'song', a: L.tracks.get(tracks[0]) };
  const topHTML = !top ? '' : top.kind === 'artist'
    ? `<div class="top-result round" data-href="#/artist/${top.a.id}">${artistArt(top.a)}<div class="t">${esc(top.a.name)}</div><div class="s"><span class="tag">Artist</span></div><button class="card-play" data-ctx="artist:${top.a.id}">${ICON.play}</button></div>`
    : top.kind === 'album'
    ? `<div class="top-result" data-href="#/album/${top.a.id}">${art(top.a.id)}<div class="t">${esc(top.a.name)}</div><div class="s">${esc(top.a.artist)} <span class="tag">Album</span></div><button class="card-play" data-ctx="album:${top.a.id}">${ICON.play}</button></div>`
    : `<div class="top-result" data-href="#/album/${top.a.albumId}">${art(top.a.albumId)}<div class="t">${esc(top.a.title)}</div><div class="s">${esc(top.a.artist)} <span class="tag">Song</span></div></div>`;
  const songs = tracks.slice(0, 4);
  const versions = new Map(tracks.map((id) => [id, versionsOf(L.tracks.get(id))]));
  el.innerHTML = `<div class="page">
    <div class="search-top"><div><h2>Top result</h2>${topHTML}</div>
      <div>${songs.length ? `<h2>Songs</h2><div class="songs-mini">${trackTable(songs, { showAlbum: false, versions })}</div>` : ''}</div></div>
    ${artists.length ? shelf('Artists', artists.slice(0, 14).map(artistCard).join('')) : ''}
    ${albums.length ? shelf('Albums', albums.slice(0, 14).map((a) => albumCard(a)).join('')) : ''}
    ${tracks.length > 4 ? `<section class="shelf"><div class="shelf-head"><h2>All songs</h2></div><div class="all-songs">${trackTable(tracks, { versions })}</div></section>` : ''}
  </div>`;
  const mini = $('.songs-mini', el); if (mini) { $('.tr.head', mini).remove(); wireTracks(mini, () => songs); }
  const all = $('.all-songs', el); if (all) wireTracks(all, () => tracks);
  fitShelves(el);
}

// ---- library
function renderLibrary(el) {
  const tab = route.q.get('tab') || 'playlists';
  const sort = route.q.get('sort') || 'name';
  const chip = (k, label) => `<a class="chip ${tab === k ? 'on' : ''}" href="#/library?tab=${k}">${label}</a>`;
  let body = '';
  if (tab === 'playlists') {
    body = `<div class="cards">
      <div class="card" data-href="#/liked"><div class="art-wrap">${likedArt()}<button class="card-play" data-ctx="liked:liked">${ICON.play}</button></div><div class="t">Favorites</div><div class="s">${U.liked.length} songs</div></div>
      <div class="card" data-href="#/make"><div class="art-wrap"><div class="art make-art">${ICON.sparkle}</div></div><div class="t">Make a playlist</div><div class="s">Describe it: "songs like…", Christmas…</div></div>
      ${U.playlists.map(playlistCard).join('')}</div>
      ${U.playlists.length ? '' : '<div class="empty"><h2>Create your first playlist</h2><p>Right-click any song or album → Add to playlist, or use the + button.</p></div>'}`;
  } else if (tab === 'albums') {
    const list = sort === 'added' ? [...L.albums.values()].sort((a, b) => b.added - a.added)
      : sort === 'artist' ? [...L.albums.values()].sort((a, b) => sortName(a.artist).localeCompare(sortName(b.artist)) || (a.year || 0) - (b.year || 0))
      : sort === 'year' ? [...L.albums.values()].sort((a, b) => (b.year || 0) - (a.year || 0)) : L.albumList;
    const s = (k, label) => `<a class="chip ${sort === k ? 'on' : ''}" href="#/library?tab=albums&sort=${k}">${label}</a>`;
    body = `<div class="chips">${s('name', 'A–Z')}${s('artist', 'Artist')}${s('added', 'Recently added')}${s('year', 'Year')}</div>
      <div class="cards" id="lib-cards"></div>`;
    el.innerHTML = `<div class="page"><h1 class="greeting">Your Library</h1><div class="chips">${chip('playlists', 'Playlists')}${chip('albums', 'Albums')}${chip('artists', 'Artists')}</div>${body}</div>`;
    return lazyCards($('#lib-cards', el), list, (a) => albumCard(a));
  } else {
    const letters = [...new Set(L.artistList.map((a) => { const c = sortName(a.name)[0]?.toUpperCase() || '#'; return /[A-Z]/.test(c) ? c : '#'; }))];
    body = `<div class="az">${letters.map((c) => `<a href="javascript:void 0" data-letter="${c}">${c}</a>`).join('')}</div><div class="cards" id="lib-cards"></div>`;
    el.innerHTML = `<div class="page"><h1 class="greeting">Your Library</h1><div class="chips">${chip('playlists', 'Playlists')}${chip('albums', 'Albums')}${chip('artists', 'Artists')}</div>${body}</div>`;
    const grid = $('#lib-cards', el);
    const lazy = lazyCards(grid, L.artistList, artistCard);
    $('.az', el).onclick = (e) => {
      const c = e.target.dataset.letter; if (!c) return;
      const i = L.artistList.findIndex((a) => { const f = sortName(a.name)[0]?.toUpperCase() || '#'; return c === '#' ? !/[A-Z]/.test(f) : f === c; });
      lazy.ensure(i + 60);
      grid.children[i]?.scrollIntoView({ block: 'start' }); view.scrollTop -= 72;
    };
    return;
  }
  el.innerHTML = `<div class="page"><h1 class="greeting">Your Library</h1><div class="chips">${chip('playlists', 'Playlists')}${chip('albums', 'Albums')}${chip('artists', 'Artists')}</div>${body}</div>`;
}
// Render big grids in chunks as you scroll.
function lazyCards(grid, list, fn, chunk = 120) {
  let n = 0;
  const more = (to = n + chunk) => { const html = list.slice(n, to).map(fn).join(''); grid.insertAdjacentHTML('beforeend', html); n = Math.min(to, list.length); };
  more();
  const onScroll = () => { if (!grid.isConnected) return view.removeEventListener('scroll', onScroll); if (n < list.length && view.scrollTop + view.clientHeight > view.scrollHeight - 800) more(); };
  view.addEventListener('scroll', onScroll);
  return { ensure: (k) => { if (k > n) more(k); } };
}

// ---- album
function renderAlbum(el) {
  const a = L.albums.get(route.id);
  if (!a) return (el.innerHTML = '<div class="page"><div class="empty"><h2>Album not found</h2></div></div>');
  const ctx = { type: 'album', id: a.id };
  const more = (L.artists.get(a.artistId)?.albums || []).filter((x) => x !== a.id).map((x) => L.albums.get(x)).filter(Boolean);
  const edIdx = albumEdition(a);
  const ids = albumTracks(a);
  const dur = ids.reduce((s, id) => s + (L.tracks.get(id)?.duration || 0), 0);
  // Versions: each folder copy of this album, labelled by quality, so duplicates are explained and choosable.
  let versions = '';
  if (a.ed) {
    const copies = a.ed.length;
    const chips = a.ed.map((e, i) => { const t = editionTracks(a, i); return `<button class="chip ${i === edIdx ? 'on' : ''}" data-ed="${i}" title="${esc(e.n)}">${esc(editionLabel(t))} · ${t.length} songs</button>`; }).join('');
    const mixed = a.ed[edIdx].t.some((slot) => slot.length > 1);
    versions = `<div class="versions">
      ${copies > 1 ? `<div class="chips">${chips}</div>` : ''}
      <div class="hint">${copies > 1 ? `Your library has ${copies} copies of this album. ` : ''}Playing the ${esc(editionLabel(ids))} copy from <b>${esc(a.ed[edIdx].n)}</b>${mixed ? ', which has some songs in more than one format' : ''}, in its original order.
        ${editionChoice.has(a.id) ? '<a href="#" id="ed-auto">Use the default copy</a>' : a.pin === edIdx ? 'This is the default copy, set by your admin.' : `Chosen by your <a href="#/settings">Audio quality</a> setting (${esc(QUALITY_OPTIONS.find((q) => q[0] === (U.prefs.quality || 'best'))[1])}).`}</div>
    </div>`;
  }
  const elsewhere = a.ew?.length ? `<div class="hint elsewhere">Songs from this album are also in: ${a.ew.map(([n, c]) => esc(n) + (c ? ` (${c})` : '')).join(', ')}.</div>` : '';
  el.innerHTML = `<div class="page no-pad">
    <div class="hero">${art(a.id)}<div class="meta"><div class="kind">Album</div><h1>${esc(a.name)}</h1>
      <div class="info"><a href="#/artist/${a.artistId}">${esc(a.artist)}</a>${a.year ? ` • ${a.year}` : ''} • ${ids.length} songs, <span>${fmtLong(dur)}</span>${ids.length ? ` • ${esc(editionLabel(ids))}` : ''}</div></div></div>
    <div class="under-hero">
      <div class="action-bar"><button class="big-play" data-ctx="album:${a.id}" title="Play the album">${ICON.play}</button>
        <button class="icon-btn" id="shuf-album" title="Shuffle play">${ICON.shuffle}</button>
        <button class="icon-btn" id="more-album" title="More options">${ICON.dots}</button></div>
      ${versions}
      <div id="album-tracks">${trackTable(ids, { ctx, showAlbum: false, showArt: false, numbering: 'track', discs: true })}</div>
      ${elsewhere}
      ${more.length ? `<div style="margin-top:40px">${shelf(`More by ${a.artist}`, more.map((x) => albumCard(x, x.year ? String(x.year) : 'Album')).join(''), `#/artist/${a.artistId}`)}</div>` : ''}
    </div></div>`;
  wireTracks($('#album-tracks', el), () => ids, ctx);
  $$('[data-ed]', el).forEach((b) => b.onclick = () => { editionChoice.set(a.id, +b.dataset.ed); render(); });
  const auto = $('#ed-auto', el); if (auto) auto.onclick = (e) => { e.preventDefault(); editionChoice.delete(a.id); render(); };
  $('#shuf-album', el).onclick = () => { if (!P.shuffle) setShuffle(true); playList(ids, Math.floor(Math.random() * ids.length), ctx); };
  $('#more-album', el).onclick = (e) => collectionMenu(e.clientX, e.clientY, ids, ['-', { text: 'Go to artist', fn: () => go(`#/artist/${a.artistId}`) }]);
  tintHero(a.id);
  fitShelves(el);
}

// ---- artist
function renderArtist(el) {
  const r = L.artists.get(route.id);
  if (!r) return (el.innerHTML = '<div class="page"><div class="empty"><h2>Artist not found</h2></div></div>');
  const ctx = { type: 'artist', id: r.id };
  const albums = r.albums.map((id) => L.albums.get(id)).filter(Boolean).sort((a, b) => (b.year || 0) - (a.year || 0));
  const hits = artistHits(r, 30);
  const popular = hits.slice(0, 10);
  const songs = new Set(L.list.filter((t) => t.artistId === r.id || r.albums.includes(t.albumId)).map(copyKey)).size;
  const appears = [...new Set(L.list.filter((t) => t.artistId === r.id && !r.albums.includes(t.albumId)).map((t) => t.albumId))].map((id) => L.albums.get(id)).filter(Boolean);
  el.innerHTML = `<div class="page no-pad">
    <div class="hero artist">${artistArt(r)}<div class="meta"><div class="kind">Artist</div><h1>${esc(r.name)}</h1>
      <div class="info">${albums.length} albums • ${songs} songs</div></div></div>
    <div class="under-hero">
      <div class="action-bar"><button class="big-play" data-ctx="artist:${r.id}" title="Play top songs">${ICON.play}</button>
        <button class="icon-btn" id="shuf-artist" title="Shuffle all songs">${ICON.shuffle}</button>
        ${albums.length ? `<button class="pill-btn ghost" id="play-albums" title="Every album start to finish, oldest first">Play albums in order</button>` : ''}</div>
      <h2 class="sec">Popular</h2><div id="pop">${trackTable(popular, { ctx, showAlbum: true })}</div>
      ${hits.length > 10 ? `<button class="pill-btn ghost" id="more-hits" style="margin-top:12px">Show more</button>` : ''}
      <div style="margin-top:40px">${shelf('Discography', albums.map((a) => albumCard(a, `${a.year || ''}${a.year ? ' • ' : ''}Album`)).join(''))}</div>
      ${appears.length ? shelf('Appears on', appears.map((a) => albumCard(a)).join('')) : ''}
    </div></div>`;
  $$('.cards.row', el).forEach((c) => c.classList.remove('row')); // show whole discography
  wireTracks($('#pop', el), () => popular, ctx);
  const moreBtn = $('#more-hits', el);
  if (moreBtn) moreBtn.onclick = () => {
    popular.splice(0, popular.length, ...hits);
    $('#pop', el).innerHTML = trackTable(popular, { ctx, showAlbum: true });
    moreBtn.hidden = true; markPlaying();
  };
  $('#shuf-artist', el).onclick = () => {
    if (!P.shuffle) setShuffle(true);
    const ids = artistHits(r, 100000);
    playList(ids, Math.floor(Math.random() * ids.length), ctx);
  };
  const pa = $('#play-albums', el);
  if (pa) pa.onclick = () => { if (P.shuffle) setShuffle(false); playList(discographyIds(r.id), 0, { type: 'discography', id: r.id }); };
  tintHero(albums[0]?.id);
}

// ---- playlist & liked
function renderPlaylist(el) {
  const pl = U.playlists.find((p) => p.id === route.id);
  if (!pl) return (el.innerHTML = '<div class="page"><div class="empty"><h2>Playlist not found</h2></div></div>');
  const ctx = { type: 'playlist', id: pl.id };
  const dur = pl.tracks.reduce((s, id) => s + (L.tracks.get(id)?.duration || 0), 0);
  el.innerHTML = `<div class="page no-pad">
    <div class="hero">${playlistArt(pl)}<div class="meta"><div class="kind">Playlist</div><h1 class="editable" title="Click to rename">${esc(pl.name)}</h1>
      <div class="info"><b>You</b> • ${pl.tracks.length} songs${dur ? `, ${fmtLong(dur)}` : ''}</div></div></div>
    <div class="under-hero">
      <div class="action-bar">${pl.tracks.length ? `<button class="big-play" data-ctx="playlist:${pl.id}" title="Play">${ICON.play}</button>
        <button class="icon-btn" id="shuf-pl" title="Shuffle play">${ICON.shuffle}</button>` : ''}
        <button class="icon-btn" id="more-pl" title="More options">${ICON.dots}</button>
        <button class="icon-btn danger" id="del-pl" title="Delete playlist">${ICON.trash}</button></div>
      <div id="pl-tracks">${pl.tracks.length ? trackTable(pl.tracks, { ctx }) : `<div class="empty"><h2>Let's find something for your playlist</h2><p>Right-click any song and choose <b>Add to playlist…</b></p><p><a class="pill-btn" href="#/search">Search</a> <a class="pill-btn ghost" href="#/make">Make one from a prompt</a></p></div>`}</div>
    </div></div>`;
  wireTracks($('#pl-tracks', el), () => pl.tracks, ctx);
  $('h1', el).onclick = () => renamePlaylist(pl.id);
  $('#del-pl', el).onclick = () => deletePlaylist(pl.id);
  $('#shuf-pl', el) && ($('#shuf-pl', el).onclick = () => { if (!P.shuffle) setShuffle(true); playList(pl.tracks, Math.floor(Math.random() * pl.tracks.length), ctx); });
  $('#more-pl', el).onclick = (e) => menu(e.clientX, e.clientY, [
    ...(pl.tracks.length ? [{ text: 'Add to queue', fn: () => addToQueue(pl.tracks) }] : []),
    { text: 'Rename', fn: () => renamePlaylist(pl.id) },
    { text: 'Delete', fn: () => deletePlaylist(pl.id) },
  ]);
  const first = L.tracks.get(pl.tracks[0]);
  tintHero(first?.albumId, hue(pl.id));
}
function renderLiked(el) {
  const ctx = { type: 'liked', id: 'liked' };
  const ids = U.liked.filter((id) => L.tracks.has(id));
  el.innerHTML = `<div class="page no-pad">
    <div class="hero" style="--hero:#5038a0">${likedArt()}<div class="meta"><div class="kind">Playlist</div><h1>Favorites</h1>
      <div class="info"><b>You</b> • ${ids.length} songs</div></div></div>
    <div class="under-hero" style="--hero-dim:#2a1f58">
      <div class="action-bar">${ids.length ? `<button class="big-play" data-ctx="liked:liked" title="Play">${ICON.play}</button>
        <button class="icon-btn" id="shuf-liked" title="Shuffle play">${ICON.shuffle}</button>` : ''}</div>
      <div id="liked-tracks">${ids.length ? trackTable(ids, { ctx }) : '<div class="empty"><h2>Your favorites will appear here</h2><p>Tap the heart next to any song, or press F while it plays. Favorites build up into a running playlist, newest first.</p></div>'}</div>
    </div></div>`;
  view.style.setProperty('--hero', '#5038a0'); view.style.setProperty('--hero-dim', '#2a1f58');
  $('#topbar').style.setProperty('--top-bg', '#2a1f58');
  wireTracks($('#liked-tracks', el), () => ids, ctx);
  $('#shuf-liked', el) && ($('#shuf-liked', el).onclick = () => { if (!P.shuffle) setShuffle(true); playList(ids, Math.floor(Math.random() * ids.length), ctx); });
}

// ------------------------------------------------------------------ account menu + settings
$('#avatar-btn').onclick = (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  menu(r.right - 200, r.bottom + 8, [
    { label: `Signed in as ${U.name}${U.admin ? ' (admin)' : ''}` },
    { text: 'Settings', fn: () => go('#/settings') },
    ...(U.admin ? [{ text: 'Admin', fn: () => go('#/admin') }] : []),
    '-',
    { text: 'Log out', fn: () => { syncPlayer(true); location.href = 'logout'; } },
  ]);
};

const toggle = (key, checked) => `<label class="switch"><input type="checkbox" data-pref="${key}" ${checked ? 'checked' : ''}><span></span></label>`;
function renderSettings(el) {
  const p = U.prefs;
  el.innerHTML = `<div class="page settings">
    <h1>Settings</h1>
    <section><h2>Account</h2>
      <div class="set-row"><div><div class="lbl">Signed in as <b>${esc(U.name)}</b>${U.admin ? '<span class="tag-admin">admin</span>' : ''}</div>
        <div class="hint">Your playlists, favorites, play history and these settings belong to this account.</div></div>
        <a class="pill-btn ghost" href="logout">Log out</a></div>
      <form class="form" id="pw-form" autocomplete="on">
        <input type="text" name="username" value="${esc(U.name)}" autocomplete="username" hidden>
        <input class="field" type="password" name="current" placeholder="Current password" autocomplete="current-password" required>
        <input class="field" type="password" name="next" placeholder="New password (8+ characters)" autocomplete="new-password" minlength="8" required>
        <input class="field" type="password" name="again" placeholder="Repeat new password" autocomplete="new-password" required>
        <button class="pill-btn">Change password</button>
        <div class="msg" id="pw-msg"></div>
      </form>
    </section>
    <section><h2>Playback</h2>
      <div class="set-row"><div><div class="lbl">Autoplay</div><div class="hint">When your music ends, keep playing similar songs.</div></div>${toggle('autoplay', p.autoplay)}</div>
      <div class="set-row"><div><div class="lbl">Continue on any device</div><div class="hint">Save your queue and position to your account so you can pick up where you left off on another device.</div></div>${toggle('resume', p.resume)}</div>
    </section>
    <section><h2>Audio quality</h2>
      <div class="set-row"><div><div class="lbl">When a song or album is on the NAS more than once</div>
        <div class="hint">Many songs exist in several copies (an MP3 and a FLAC rip, compilations). This picks which copy plays on album pages, in search, on artist pages and in generated playlists. Album pages still let you choose a specific copy.</div></div></div>
      <div class="quality-opts">${QUALITY_OPTIONS.map(([k, label, hint]) => `<label class="qopt ${p.quality === k ? 'on' : ''}"><input type="radio" name="quality" value="${k}" ${p.quality === k ? 'checked' : ''}><div><div class="lbl">${label}</div><div class="hint">${hint}</div></div></label>`).join('')}</div>
    </section>
    <section><h2>Sound</h2><div class="snd-inline" id="snd-settings"></div></section>
    <section><h2>Appearance</h2>
      <div class="set-row"><div><div class="lbl">Accent color</div><div class="hint">Used for buttons, progress bars and highlights.</div></div>
        <div class="swatches">${(U.accents || []).map((c) => `<button class="swatch ${c === p.accent ? 'on' : ''}" data-accent="${c}" style="background:${c}" title="${c}"></button>`).join('')}</div></div>
    </section>
    ${U.admin ? `<section><h2>Admin</h2><div class="set-row"><div><div class="lbl">Library, duplicates and accounts</div><div class="hint">Rescan the NAS, review duplicate copies, and manage who can sign in.</div></div><a class="pill-btn ghost" href="#/admin">Open Admin</a></div></section>` : ''}
  </div>`;

  renderSoundPanel($('#snd-settings', el));
  el.querySelectorAll('[data-pref]').forEach((cb) => cb.onchange = () => {
    savePrefs({ [cb.dataset.pref]: cb.checked }, true);
    if (cb.dataset.pref === 'resume' && cb.checked) syncPlayer();
    toast('Saved');
  });
  el.querySelectorAll('input[name=quality]').forEach((r) => r.onchange = () => {
    savePrefs({ quality: r.value }, true);
    el.querySelectorAll('.qopt').forEach((x) => x.classList.toggle('on', x.contains(r)));
    toast('Saved');
  });
  el.querySelectorAll('[data-accent]').forEach((b) => b.onclick = () => {
    savePrefs({ accent: b.dataset.accent }, true); applyAccent();
    el.querySelectorAll('.swatch').forEach((x) => x.classList.toggle('on', x === b));
  });
  const f = $('#pw-form', el);
  f.onsubmit = async (e) => {
    e.preventDefault();
    const msg = $('#pw-msg', el); msg.className = 'msg';
    if (f.next.value !== f.again.value) { msg.textContent = "New passwords don't match."; msg.classList.add('err'); return; }
    const r = await fetch('api/me/password', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Nasify-User': U.name }, body: JSON.stringify({ current: f.current.value, next: f.next.value }) });
    const d = await r.json().catch(() => ({}));
    msg.textContent = r.ok ? 'Password changed. Your other devices have been signed out.' : (d.error || 'Could not change password.');
    msg.classList.add(r.ok ? 'ok' : 'err');
    if (r.ok) f.reset();
  };
}

async function renderUsers(box) {
  let users;
  try { users = await api('users'); } catch { box.textContent = 'Could not load users.'; return; }
  const qname = (k) => (QUALITY_OPTIONS.find((q) => q[0] === (k || 'best')) || [])[1] || '';
  box.innerHTML = `<table class="users"><tr><th>User</th><th>Last sign-in</th><th></th></tr>
    ${users.map((u) => `<tr data-user="${esc(u.name)}"><td>${esc(u.name)}${u.admin ? '<span class="tag-admin">admin</span>' : ''}${u.name === U.name ? ' <span class="hint">(you)</span>' : ''}
        <div class="hint">${u.playlists ?? 0} playlists · ${u.liked ?? 0} favorites · ${(u.plays ?? 0).toLocaleString()} plays · ${esc(qname(u.quality))}</div></td>
      <td class="hint nowrap">${typeof fmtAgo === 'function' ? fmtAgo(u.lastLogin) : ''}</td>
      <td>${u.name === U.name ? '' : `<button class="link-btn" data-act="admin">${u.admin ? 'Remove admin' : 'Make admin'}</button>`}
        <button class="link-btn" data-act="reset">Reset password</button>
        <button class="link-btn" data-act="signout" title="Signs this account out on every device${u.name === U.name ? ', including this one' : ''}">Sign out everywhere</button>
        ${u.name === U.name ? '' : '<button class="link-btn danger" data-act="delete">Delete</button>'}</td></tr>`).join('')}</table>
    <h2 style="font-size:16px">Add a user</h2>
    <form class="form inline" id="add-user" autocomplete="off">
      <input class="field" name="name" placeholder="Username" required pattern="[A-Za-z0-9][A-Za-z0-9_.\\-]{0,31}" title="Letters, numbers, dot, dash or underscore">
      <input class="field" name="password" type="password" placeholder="Password (8+ characters)" minlength="8" required autocomplete="new-password">
      <label class="check"><input type="checkbox" name="admin"> Admin</label>
      <button class="pill-btn">Add</button>
    </form><div class="msg" id="user-msg"></div>`;
  const msg = $('#user-msg', box);
  const report = async (r, ok) => {
    const d = await r.json().catch(() => ({}));
    msg.className = 'msg ' + (r.ok ? 'ok' : 'err'); msg.textContent = r.ok ? ok : (d.error || `Failed (${r.status})`);
    return r.ok;
  };
  const call = (path, method, body) => fetch('api/' + path, { method, headers: { 'Content-Type': 'application/json', 'X-Nasify-User': U.name }, body: body ? JSON.stringify(body) : undefined });
  $('#add-user', box).onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const r = await call('users', 'POST', { name: f.name.value, password: f.password.value, admin: f.admin.checked });
    if (await report(r, `Added ${f.name.value.toLowerCase()}.`)) { const keep = msg.textContent; await renderUsers(box); $('#user-msg', box).className = 'msg ok'; $('#user-msg', box).textContent = keep; }
  };
  box.querySelector('.users').onclick = async (e) => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const name = b.closest('tr').dataset.user, u = users.find((x) => x.name === name);
    if (b.dataset.act === 'admin') {
      if (await report(await call(`users/${encodeURIComponent(name)}`, 'PATCH', { admin: !u.admin }), 'Saved.')) renderUsers(box);
    } else if (b.dataset.act === 'reset') {
      const pw = prompt(`New password for ${name} (8+ characters). This signs them out everywhere.`);
      if (pw) await report(await call(`users/${encodeURIComponent(name)}`, 'PATCH', { password: pw }), `Password reset for ${name}.`);
    } else if (b.dataset.act === 'signout') {
      if (!confirm(`Sign ${name === U.name ? 'yourself' : name} out on every device?`)) return;
      if (await report(await call(`users/${encodeURIComponent(name)}`, 'PATCH', { signOut: true }), `${name} has been signed out everywhere.`) && name === U.name) location.href = 'login';
    } else if (b.dataset.act === 'delete') {
      if (!confirm(`Delete ${name}? Their playlists, favorites and history are deleted too. This can't be undone.`)) return;
      if (await report(await call(`users/${encodeURIComponent(name)}`, 'DELETE'), `Deleted ${name}.`)) { const keep = msg.textContent; await renderUsers(box); $('#user-msg', box).className = 'msg ok'; $('#user-msg', box).textContent = keep; }
    }
  };
}

// ------------------------------------------------------------------ scan status & boot
$('#rescan-btn').onclick = async () => { await api('rescan', { method: 'POST' }); toast('Rescanning the NAS…'); pollStatus(); };
let statusTimer;
async function pollStatus() {
  clearTimeout(statusTimer);
  try {
    const s = await api('status');
    const el = $('#scan-status');
    if (s.running) {
      el.textContent = `Scanning… ${s.done.toLocaleString()} files`;
      const e = $('#empty-status'); if (e) e.textContent = `Scanning ${s.musicDir}… ${s.done.toLocaleString()} files read so far.`;
      if (s.done > 0 && $('#empty-status') && (await loadLibrary()) && L.list.length) render();
      statusTimer = setTimeout(pollStatus, 3000);
    } else {
      el.textContent = `${s.tracks.toLocaleString()} songs`;
      el.title = s.lastError ? `Last scan: ${new Date(s.scannedAt).toLocaleString()}\nLast error: ${s.lastError}` : `Last scan: ${new Date(s.scannedAt).toLocaleString()}`;
      if (await loadLibrary()) render();
      if (!s.tracks) { const e = $('#empty-status'); if (e) e.textContent = s.lastError ? `Couldn't read ${s.musicDir}: ${s.lastError}` : `No audio files found in ${s.musicDir}.`; }
    }
  } catch { statusTimer = setTimeout(pollStatus, 10000); }
}

(async function boot() {
  view.innerHTML = '<div class="loading"><div class="spinner"></div>Loading your library…</div>';
  try {
    await Promise.all([loadLibrary(), loadUser()]);
  } catch (e) {
    view.innerHTML = `<div class="page"><div class="empty"><h2>Can't reach the server</h2><p>${esc(e.message)}</p></div></div>`;
    return;
  }
  $('#avatar-btn').textContent = (U.name || '?')[0];
  $('#rescan-btn').hidden = !U.admin;
  restorePlayer();
  renderControls();
  render();
  pollStatus();
})();
