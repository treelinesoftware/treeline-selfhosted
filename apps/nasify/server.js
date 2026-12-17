// Nasify — Spotify-style player for a music folder (e.g. the NAS NFS share).
// Config (env): MUSIC_DIR, PORT, HOST, DATA_DIR, SCAN_CONCURRENCY, RESCAN_HOURS
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseFile, selectCover } from 'music-metadata';
import { createAuth } from './auth.js';
import { createLyrics } from './lyrics.js';
import { createVideos } from './videos.js';
import { createCharts } from './charts.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MUSIC_DIR = path.resolve(process.env.MUSIC_DIR || '/mnt/nas/music');
const PORT = Number(process.env.PORT || 3200);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONCURRENCY = Number(process.env.SCAN_CONCURRENCY || 16);
const RESCAN_HOURS = Number(process.env.RESCAN_HOURS || 6);

const LIB_FILE = path.join(DATA_DIR, 'library.json');
// Admin choices about duplicate copies: folders hidden from the app, and which copy of an album is the default.
const ADMIN_FILE = path.join(DATA_DIR, 'admin.json');
const auth = createAuth(DATA_DIR);
const USERS_DIR = path.join(DATA_DIR, 'users');
const COVER_DIR = path.join(DATA_DIR, 'covers');
// Only this folder is indexed for the Videos section (not movies or TV elsewhere on the NAS).
const VIDEO_DIR = path.resolve(process.env.VIDEO_DIR || path.join(MUSIC_DIR, '02a. Music Videos'));

// Browsers play these natively; anything else is transcoded to MP3 with ffmpeg.
const NATIVE = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
  '.wav': 'audio/wav', '.webm': 'audio/webm',
};
const TRANSCODE = new Set(['.wma', '.ape', '.wv', '.aif', '.aiff', '.alac', '.dsf', '.mpc', '.tta']);
const AUDIO_EXT = new Set([...Object.keys(NATIVE), ...TRANSCODE]);
const COVER_NAMES = ['cover', 'folder', 'front', 'album', 'albumart', 'albumartsmall'];
const IMG_EXT = ['.jpg', '.jpeg', '.png', '.webp'];

const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const norm = (s) => (s || '').trim().toLowerCase();
// Artist identity ignores case, accents, punctuation and spacing: "AC/DC", "AC-DC", "ACDC" are one artist.
// (public/app.js has the same function, to match tracks to artists.)
const artistKey = (s) => { const n = norm(s).normalize('NFD').replace(/[\u0300-\u036f]/g, ''); return n.replace(/[^\p{L}\p{N}]/gu, '') || n; };

fs.mkdirSync(COVER_DIR, { recursive: true });

// ---------------------------------------------------------------- state
let lib = { scannedAt: 0, tracks: {} };   // tracks keyed by id
let view = null;                           // derived albums/artists, gzipped payload
let scan = { running: false, done: 0, found: 0, errors: 0, startedAt: 0, lastError: null };

function loadJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
async function saveJSON(file, data) {
  const tmp = file + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(data));
  await fsp.rename(tmp, file);
}
lib = loadJSON(LIB_FILE, lib);
// lyricsOnline: look up lyrics on lrclib.net when a song has none of its own
// chartsOnline: fetch weekly Billboard charts (by date only) for "top 10 on a date" playlists
let adminCfg = { hidden: [], pinned: {}, lyricsOnline: true, chartsOnline: true, ...loadJSON(ADMIN_FILE, {}) };
const saveAdmin = () => saveJSON(ADMIN_FILE, adminCfg);
const lyrics = createLyrics({ dataDir: DATA_DIR, musicDir: MUSIC_DIR, getTrack: (id) => lib.tracks[id], onlineAllowed: () => adminCfg.lyricsOnline !== false });
const videos = createVideos({ dataDir: DATA_DIR, videoDir: VIDEO_DIR });
const charts = createCharts({ dataDir: DATA_DIR, getTracks: () => lib.tracks, getScannedAt: () => lib.scannedAt,
  songKey: (s) => songKey(s), artistKey: (s) => artistKey(s), onlineAllowed: () => adminCfg.chartsOnline !== false });
// ---------------------------------------------------------------- per-user data
const ACCENTS = ['#1ed760', '#3d91f4', '#f573a0', '#ffa42b', '#af2896', '#e91429', '#00d2c6', '#c7b8ff'];
const QUALITIES = ['best', 'cd', 'mp3', 'saver'];
const DEFAULT_PREFS = { accent: ACCENTS[0], autoplay: true, resume: true, volume: 1, shuffle: false, repeat: 'off', quality: 'best' };
const userCache = new Map();   // name -> data
const userSaves = new Map();   // name -> promise chain
fs.mkdirSync(USERS_DIR, { recursive: true });
const userPath = (name) => path.join(USERS_DIR, `${name}.json`);
function userData(name) {
  let d = userCache.get(name);
  if (!d) {
    const raw = loadJSON(userPath(name), {});
    d = { playlists: [], liked: [], recent: [], plays: {}, player: null, ...raw, prefs: { ...DEFAULT_PREFS, ...(raw.prefs || {}) } };
    userCache.set(name, d);
  }
  return d;
}
function saveUserData(name) {
  const chain = (userSaves.get(name) || Promise.resolve())
    .then(() => (userCache.has(name) ? saveJSON(userPath(name), userCache.get(name)) : null)).catch(console.error);
  userSaves.set(name, chain);
  return chain;
}
function cleanPrefs(b) {
  const p = {};
  if (ACCENTS.includes(b.accent)) p.accent = b.accent;
  for (const k of ['autoplay', 'resume', 'shuffle']) if (typeof b[k] === 'boolean') p[k] = b[k];
  if (typeof b.volume === 'number' && b.volume >= 0 && b.volume <= 1) p.volume = b.volume;
  if (['off', 'all', 'one'].includes(b.repeat)) p.repeat = b.repeat;
  if (QUALITIES.includes(b.quality)) p.quality = b.quality;
  // sound effects (equalizer, spatial, leveling), applied in the browser
  if (b.sound && typeof b.sound === 'object') {
    const s = b.sound;
    p.sound = {
      on: !!s.on,
      preset: typeof s.preset === 'string' ? s.preset.slice(0, 20) : 'flat',
      bands: Array.isArray(s.bands) && s.bands.length === 10 ? s.bands.map((x) => Math.max(-12, Math.min(12, Math.round(Number(x) * 2) / 2 || 0))) : Array(10).fill(0),
      spatial: ['off', 'wide', 'crossfeed', 'room', 'hall'].includes(s.spatial) ? s.spatial : 'off',
      level: !!s.level,
    };
  }
  return p;
}

// ---------------------------------------------------------------- derived view
// "081. AC DC - Hells Bells (2003 Remaster)" -> "hellsbells"
const songKey = (title) => norm(title).replace(/\s*[([{].*?[)\]}]/g, '').replace(/^\d+[\s.\-_)]+(?:.*? - )?/, '')
  .normalize('NFD').replace(/[^\p{L}\p{N}]/gu, '');
// Title key without a leading artist name ("Pearl Jam Once" -> "once").
const songKeyFor = (t) => { const k = songKey(t.title), a = artistKey(t.artist); return a && k.startsWith(a) && k.length > a.length + 2 ? k.slice(a.length) : k; };
// Edit distance, giving up past `max` (for typo'd titles: "Sqealer" / "Squealer").
function lev(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]; let best = i;
    for (let j = 1; j <= b.length; j++) { cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); if (cur[j] < best) best = cur[j]; }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
const mostCommon = (list) => { const m = new Map(); let best = null; for (const x of list) { const n = (m.get(x) || 0) + 1; m.set(x, n); if (!best || n > m.get(best)) best = x; } return best; };

// Albums are grouped by artist + album name, so the same album ripped twice, or single songs in
// compilation/curated folders that keep their original album tag, all land on one album page.
// Keep one copy of each song: prefer the folder that holds most of the album (the real album
// rip), then the bigger file. Other copies stay in the library (search, playlists), just not here.
function dedupeAlbum(a) {
  const T = (id) => lib.tracks[id];
  const perDir = new Map();
  for (const id of a.tracks) { const d = path.dirname(T(id).path); perDir.set(d, (perDir.get(d) || 0) + 1); }
  const main = [...perDir.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0][0];
  const parent = path.dirname(main);
  // the main folder and its multi-disc siblings ("Album/CD1", "Album/CD2") first, then bigger folders, then bigger files
  const rank = (d) => (d === main ? 0 : path.dirname(d) === parent && perDir.get(d) >= 3 ? 1 : 2);
  const ordered = [...a.tracks].sort((x, y) => {
    const dx = path.dirname(T(x).path), dy = path.dirname(T(y).path);
    return rank(dx) - rank(dy) || perDir.get(dy) - perDir.get(dx) || (T(y).size || 0) - (T(x).size || 0);
  });
  // A track is a copy of one already kept when it has the same title and comes from another folder,
  // or from the same folder with the same track number (or, untagged, the same length); or when it
  // sits at the same disc/track position with the same length ("Givin the Dog a Bone").
  const various = /^(various artists|unknown artist)$/i.test(a.artist);
  const byTitle = new Map(), bySlot = new Map(), keyOf = new Map(), kept = [];
  const close = (x, y, sec) => Math.abs((x.duration || 0) - (y.duration || 0)) <= sec;
  // A typo'd title of a song kept from another folder: same length of song, title off by a letter or two.
  // (Titles with numbers are skipped so "Part 1" and "Part 2" stay separate.)
  const isTypoOf = (o, k, t, d) => {
    const max = k.length >= 12 ? 2 : 1;
    return o.d !== d && close(o.t, t, 10) && !/\d/.test(o.k) && lev(o.k, k, max) <= max;
  };
  for (const id of ordered) {
    const t = T(id), d = path.dirname(t.path), disc = t.disc || 1;
    // On compilations the same title by another artist is a different song (a cover), not a copy.
    const k = (various ? artistKey(t.artist) + '|' : '') + (songKeyFor(t) || id), slot = t.no && !various ? `${disc}:${t.no}` : null;
    const isCopy = (byTitle.get(k) || []).some((o) => o.d !== d || (t.no ? o.t.no === t.no && (o.t.disc || 1) === disc : close(o.t, t, 3)))
      || (slot && (bySlot.get(slot) || []).some((o) => close(o.t, t, 4) && (t.duration || 0) > 0))
      || (k.length >= 6 && !/\d/.test(k) && kept.some((kid) => isTypoOf(keyOf.get(kid), k, t, d)));
    if (isCopy) continue;
    const o = { t, d };
    if (!byTitle.has(k)) byTitle.set(k, []); byTitle.get(k).push(o);
    if (slot) { if (!bySlot.has(slot)) bySlot.set(slot, []); bySlot.get(slot).push(o); }
    keyOf.set(id, { k, d, t });
    kept.push(id);
  }
  kept.sort((x, y) => (T(x).disc || 1) - (T(y).disc || 1) || (T(x).no || 0) - (T(y).no || 0) || T(x).path.localeCompare(T(y).path));
  a.tracks = kept;
  a.copies = ordered.length - kept.length;
  a.dir = main;
  a.duration = kept.reduce((s, id) => s + (T(id).duration || 0), 0);
  a.year = mostCommon(kept.filter((id) => path.dirname(T(id).path) === main).map((id) => T(id).year).filter(Boolean)) || a.year;
  a.added = Math.max(0, ...kept.map((id) => T(id).mtime || 0));

  // Editions: each folder copy of the album (CD1/CD2 subfolders count as one), so the page can play
  // one release exactly as it was made, and the user's quality setting can choose between them.
  // Within an edition, copies of the same track (an MP3 and a FLAC side by side) share a slot.
  const eds = new Map();
  for (const id of ordered) {
    const t = T(id), ek = editionKey(path.dirname(t.path));
    let e = eds.get(ek); if (!e) eds.set(ek, (e = { key: ek, slots: new Map() }));
    const sk = (various ? artistKey(t.artist) + '|' : '') + (songKeyFor(t) || id) + '|' + (t.no ? `${t.disc || 1}:${t.no}` : Math.round((t.duration || 0) / 5));
    let s = e.slots.get(sk); if (!s) e.slots.set(sk, (s = [])); s.push(id);
  }
  const list = [...eds.values()];
  const most = Math.max(...list.map((e) => e.slots.size));
  // A copy has at least 2 of the album's songs; single songs in other folders are just "also in".
  const full = list.filter((e) => e.slots.size >= Math.max(2, most * 0.5));
  const hasCopies = full.some((e) => [...e.slots.values()].some((s) => s.length > 1));
  delete a.ed; delete a.ew; delete a.pin;
  full.sort((x, y) => y.slots.size - x.slots.size);
  albumEds.set(a.id, full.map((e) => ({ key: e.key, ids: [...e.slots.values()].flat(), songs: e.slots.size })));
  if (full.length > 1 || hasCopies) {
    const first = (s) => T(s[0]);
    const pin = full.findIndex((e) => e.key === adminCfg.pinned[a.id]);
    if (pin >= 0) a.pin = pin;   // the admin's default copy for everyone (a user's own pick still wins)
    a.ed = full.map((e) => ({
      n: path.basename(e.key),
      t: [...e.slots.values()].sort((x, y) => (first(x).disc || 1) - (first(y).disc || 1) || (first(x).no || 0) - (first(y).no || 0) || first(x).path.localeCompare(first(y).path)),
    }));
  }
  const elsewhere = list.filter((e) => !full.includes(e)).sort((x, y) => y.slots.size - x.slots.size);
  if (elsewhere.length) a.ew = elsewhere.slice(0, 8).map((e) => [path.basename(e.key), e.slots.size]).concat(elsewhere.length > 8 ? [[`${elsewhere.length - 8} more`, 0]] : []);
}
// "Album/CD1", "Album (Disc 2)", "Album/Disc 3 Rarities" -> one edition per album, not per disc folder.
const DISC_DIR = /^(.*?)[\s._-]*[([]?\s*(?:cd|dis[ck])[\s._-]*\d{1,2}\s*[)\]]?$/i;
const DISC_PREFIX = /^[([]?\s*(?:cd|dis[ck])[\s._-]*\d{1,2}\b/i;
function editionKey(dir) {
  if (DISC_PREFIX.test(path.basename(dir))) return path.dirname(dir);
  const m = path.basename(dir).match(DISC_DIR);
  return m ? (m[1].trim() ? path.join(path.dirname(dir), m[1].trim()) : path.dirname(dir)) : dir;
}

// Tracks in folders the admin hid are left out of the library; playlists that point at them
// are redirected to another copy of the same song (alias), so nothing breaks.
function isHiddenTrack(t, hidden) {
  if (!hidden.size) return false;
  const d = path.dirname(t.path);
  return hidden.has(d) || hidden.has(editionKey(d));
}
const albumEds = new Map();   // albumId -> [{ key, ids, songs }] (admin duplicate report)
function splitAlbums(groups, base) {
  const out = new Map();
  for (const [aid, ts] of groups) {
    const eds = new Map();   // edition folder -> { songs:Set, ids:[] }
    for (const t of ts) {
      const k = editionKey(path.dirname(t.path));
      let e = eds.get(k); if (!e) eds.set(k, (e = { songs: new Set(), ids: [] }));
      e.songs.add(songKeyFor(t) + '|' + artistKey(t.artist)); e.ids.push(t.id);
    }
    if (eds.size === 1) { for (const t of ts) out.set(t.id, aid); continue; }
    // union-find over folders that share enough songs to be copies of one release
    const list = [...eds.values()], parent = list.map((_, i) => i);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const [x, y] = list[i].songs.size <= list[j].songs.size ? [list[i], list[j]] : [list[j], list[i]];
      let shared = 0; for (const s of x.songs) if (y.songs.has(s)) shared++;
      if (shared >= Math.max(1, Math.ceil(x.songs.size * 0.3))) parent[find(i)] = find(j);
    }
    const clusters = new Map();
    list.forEach((e, i) => { const r = find(i); let c = clusters.get(r); if (!c) clusters.set(r, (c = { eds: [], songs: new Set() })); c.eds.push(e); for (const s of e.songs) c.songs.add(s); });
    const sorted = [...clusters.values()].sort((x, y) => y.songs.size - x.songs.size);
    const various = /^(various artists|unknown artist)$/i.test(base.get(ts[0].id).albumArtist);
    sorted.forEach((c, i) => {
      // The biggest release keeps the album id. A few stray songs of a real artist's album (in a
      // compilation folder, say) stay with it; anything else becomes an album of its own.
      const own = i > 0 && (various || c.songs.size >= 3);
      const id = own ? hash(aid + '|' + c.eds.map((e) => e.ids[0]).sort()[0]) : aid;
      for (const e of c.eds) for (const tid of e.ids) out.set(tid, id);
    });
  }
  return out;
}
function buildView() {
  const albums = new Map();
  const artists = new Map();
  albumEds.clear();
  const hidden = new Set(adminCfg.hidden);
  const all = Object.values(lib.tracks);
  // Hidden copies and empty (0-byte) files, which can't play, stay out of the library.
  const tracks = all.filter((t) => t.size > 0 && !isHiddenTrack(t, hidden));
  const alias = {};
  if (tracks.length < all.length) {
    const byKey = new Map();
    for (const t of tracks) { const k = songKeyFor(t) + '|' + artistKey(t.artist); let l = byKey.get(k); if (!l) byKey.set(k, (l = [])); l.push(t); }
    for (const t of all) {
      if (!isHiddenTrack(t, hidden)) continue;
      const cands = byKey.get(songKeyFor(t) + '|' + artistKey(t.artist)) || [];
      const best = cands.filter((c) => Math.abs((c.duration || 0) - (t.duration || 0)) <= 8).sort((x, y) => qualityScore(y) - qualityScore(x))[0];
      if (best) alias[t.id] = best.id;
    }
  }

  // Work out each folder+album's artist: the album-artist tag if any track has one,
  // else the single track artist, else "Various Artists" (untagged compilations).
  const groupArtist = new Map();
  for (const t of tracks) {
    const g = path.dirname(t.path) + '\u0000' + norm(t.album);
    const e = groupArtist.get(g) || { tag: '', artists: new Set() };
    if (t.albumArtist && !e.tag) e.tag = t.albumArtist;
    if (t.artist) e.artists.add(norm(t.artist) + '\u0000' + t.artist);
    groupArtist.set(g, e);
  }
  for (const e of groupArtist.values()) {
    e.name = e.tag || (e.artists.size === 1 ? [...e.artists][0].split('\u0000')[1] : e.artists.size ? 'Various Artists' : 'Unknown Artist');
  }

  // Albums are artist + album name, but unrelated releases can share a name ("Billboard Year-End
  // Hot 100" for every year, untagged "cd1" folders). Folders of one name that share no songs are
  // separate albums; folders that do share songs are copies of one album (see dedupeAlbum).
  const baseOf = (t) => {
    const albumArtist = groupArtist.get(path.dirname(t.path) + '\u0000' + norm(t.album)).name;
    const albumName = t.album || path.basename(path.dirname(t.path)) || 'Unknown Album';
    return { albumArtist, albumName, aid: hash(artistKey(albumArtist) + '\u0000' + norm(albumName)) };
  };
  const groups = new Map();   // base album id -> [track]
  const base = new Map();     // track id -> { albumArtist, albumName, aid }
  for (const t of tracks) { const b = baseOf(t); base.set(t.id, b); let g = groups.get(b.aid); if (!g) groups.set(b.aid, (g = [])); g.push(t); }
  const finalAid = splitAlbums(groups, base);

  for (const t of tracks) {
    const { albumArtist, albumName } = base.get(t.id);
    const aid = finalAid.get(t.id);
    t.albumId = aid;
    let a = albums.get(aid);
    if (!a) {
      a = { id: aid, name: albumName, artist: albumArtist, artistId: hash(artistKey(albumArtist)),
            year: t.year || null, dir: path.dirname(t.path), tracks: [], added: 0, duration: 0, genre: t.genre || null };
      albums.set(aid, a);
    }
    a.tracks.push(t.id);
    a.added = Math.max(a.added, t.mtime || 0);
    a.duration += t.duration || 0;
    if (!a.year && t.year) a.year = t.year;

    for (const name of new Set([albumArtist, t.artist].filter(Boolean))) {
      const rid = hash(artistKey(name));
      let r = artists.get(rid);
      if (!r) { r = { id: rid, name, albums: new Set(), tracks: 0, spellings: new Map() }; artists.set(rid, r); }
      r.tracks++;
      r.spellings.set(name, (r.spellings.get(name) || 0) + 1);
      if (name === albumArtist) r.albums.add(aid);
    }
  }

  // Show each artist under its most common spelling, everywhere.
  for (const r of artists.values()) r.name = [...r.spellings.entries()].sort((x, y) => y[1] - x[1])[0][0];
  for (const a of albums.values()) { const r = artists.get(a.artistId); if (r) a.artist = r.name; }
  for (const a of albums.values()) dedupeAlbum(a);

  // Folder number per track: songs that share a folder (a compilation, a curated list) are related,
  // which the "Make a playlist" feature uses to find similar artists.
  const folders = new Map();
  const folderOf = (t) => { const d = path.dirname(t.path); let i = folders.get(d); if (i === undefined) folders.set(d, (i = folders.size)); return i; };
  const payload = {
    scannedAt: lib.scannedAt,
    // compact track rows: [id, title, artist, albumId, no, disc, duration, year, folder, quality]
    // quality = "format:bits:sampleRate/100:kbps", e.g. "flac:24:960:2900", "mp3:0:441:320"
    tracks: tracks.map((t) => [t.id, t.title, t.artist || '', t.albumId, t.no || 0, t.disc || 1, Math.round(t.duration || 0), t.year || 0, folderOf(t),
      `${t.fmt || path.extname(t.path).slice(1).toLowerCase()}:${t.bits || 0}:${Math.round((t.sr || 0) / 100)}:${t.kbps || 0}`]),
    albums: [...albums.values()].map(({ dir, ...a }) => a),
    alias,   // hidden track id -> visible copy
    karaoke: tracks.filter((t) => t.cdg).map((t) => t.id),   // songs with CD+G karaoke graphics
    artists: [...artists.values()].map((r) => ({ id: r.id, name: r.name, albums: [...r.albums], tracks: r.tracks })),
  };
  const json = JSON.stringify(payload);
  adminStats = null;
  view = {
    artistCount: artists.size,
    albums,
    gz: zlib.gzipSync(json),
    raw: Buffer.from(json),
    etag: '"' + hash(json) + '"',
  };
}

// ---------------------------------------------------------------- scanner
async function* walk(dir, cdgs) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
  catch (e) { scan.errors++; scan.lastError = `${dir}: ${e.message}`; return; }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name.startsWith('@')) continue; // dotfiles, Synology @eaDir
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p, cdgs);
    else if (!e.isFile()) continue;
    else if (AUDIO_EXT.has(path.extname(e.name).toLowerCase())) yield p;
    else if (cdgs && path.extname(e.name).toLowerCase() === '.cdg') cdgs.add(path.relative(MUSIC_DIR, p).slice(0, -4).toLowerCase());
  }
}

// Top-level folder as a fallback genre: "05. Rock/..." -> "Rock"
function folderGenre(rel) {
  const top = rel.split(path.sep)[0];
  if (!top || top === rel) return '';
  return top.replace(/^\d+[a-z]?\.?\s*/i, '').trim();
}

// Bump when readTrack changes what it extracts: every file is re-read once on the next scan.
const READ_VERSION = 3;   // 3: format/bitrate/bit depth/sample rate
const BAD_GENRES = new Set(['', 'other', 'unknown', 'genre', 'misc', 'none', 'default', 'blues/r&b']);

// ID3v2.3 says "/" separates artists, so music-metadata turns "AC/DC" into ["AC", "DC"] and keeps
// only "AC". Real-world v2.3 tags almost always mean the literal name, so rejoin the frame's values.
function id3Joined(native, ids) {
  for (const ver of ['ID3v2.3', 'ID3v2.2']) {
    const vals = (native?.[ver] || []).filter((t) => ids.includes(t.id) && typeof t.value === 'string').map((t) => t.value.trim()).filter(Boolean);
    if (vals.length > 1) return vals.join('/');
    if (vals.length === 1) return vals[0];
  }
  return '';
}
// Several separate artist values in other formats (FLAC/Vorbis): "A & B", "A, B & C".
const joinNames = (a) => (a.length > 2 ? `${a.slice(0, -1).join(', ')} & ${a[a.length - 1]}` : a.join(' & '));

const LOSSLESS_FMT = new Set(['flac', 'alac', 'wav', 'aiff', 'ape', 'wv', 'tta', 'dsd', 'wmal']);
const isHiRes = (t) => !!t.lossless && ((t.bits || 0) > 16 || (t.sr || 0) > 48000);
function qualityScore(t) {
  if (t.lossless || LOSSLESS_FMT.has(t.fmt)) return isHiRes(t) ? 400 + (t.bits || 0) : 300;
  return 100 + Math.min(t.kbps || 128, 320) / 4;
}
function qualityLabel(t) {
  const name = { flac: 'FLAC', alac: 'ALAC', wav: 'WAV', aiff: 'AIFF', ape: 'APE', wv: 'WavPack', mp3: 'MP3', aac: 'AAC', vorbis: 'OGG', opus: 'Opus', wma: 'WMA' }[t.fmt] || String(t.fmt || '?').toUpperCase();
  if (t.lossless) return isHiRes(t) ? `${name} ${t.bits || 24}/${(t.sr || 0) / 1000}` : name;
  return t.kbps ? `${name} ${t.fmt === 'mp3' && t.kbps >= 315 ? 320 : t.kbps}` : name;
}
function qualityGroup(t) {
  if (t.lossless) return isHiRes(t) ? 'Hi-res lossless' : 'CD-quality lossless';
  const k = t.kbps || 0;
  return k >= 250 ? 'Lossy 256–320 kbps' : k >= 160 ? 'Lossy 160–249 kbps' : 'Lossy under 160 kbps';
}

// Short format name for quality labels: mp3, flac, alac, aac, vorbis, opus, wav, aiff, wma, ape, wv, dsd, mpc, tta.
function formatOf(ext, codec = '') {
  const c = codec.toLowerCase();
  if (ext === '.m4a' || ext === '.mp4' || ext === '.aac') return c.includes('alac') ? 'alac' : 'aac';
  if (ext === '.ogg' || ext === '.oga' || ext === '.opus' || ext === '.webm') return c.includes('opus') || ext === '.opus' ? 'opus' : 'vorbis';
  return { '.mp3': 'mp3', '.flac': 'flac', '.wav': 'wav', '.aif': 'aiff', '.aiff': 'aiff', '.wma': c.includes('lossless') ? 'wmal' : 'wma',
           '.ape': 'ape', '.wv': 'wv', '.dsf': 'dsd', '.mpc': 'mpc', '.tta': 'tta', '.alac': 'alac' }[ext] || ext.slice(1);
}

async function readTrack(abs, st) {
  const rel = path.relative(MUSIC_DIR, abs);
  const base = { id: hash(rel), path: rel, size: st.size, mtime: Math.floor(st.mtimeMs), rv: READ_VERSION };
  try {
    const { common: c, format, native } = await parseFile(abs, { skipCovers: true, duration: false });
    const fmt = formatOf(path.extname(abs).toLowerCase(), format.codec);
    const lossless = !!format.lossless || ['flac', 'alac', 'wav', 'aiff', 'ape', 'wv', 'tta', 'dsd', 'wmal'].includes(fmt);
    // File size / length is the honest number for lossless files; MPEG headers are better for lossy ones.
    const kbps = Math.round((!lossless && format.bitrate ? format.bitrate : format.duration ? (st.size * 8) / format.duration : 0) / 1000);
    const artists = c.artists?.filter(Boolean) || [];
    const albumArtists = c.albumArtists?.filter(Boolean) || [];
    const genre = (c.genres || c.genre || []).map((g) => String(g).trim()).find((g) => !BAD_GENRES.has(g.toLowerCase()) && !/^\(?\d+\)?$/.test(g));
    return {
      ...base,
      title: c.title || path.basename(abs, path.extname(abs)),
      artist: id3Joined(native, ['TPE1', 'TP1']) || (artists.length > 1 ? joinNames(artists) : c.artist || artists[0] || ''),
      albumArtist: id3Joined(native, ['TPE2', 'TP2']) || c.albumArtist || c.albumartist || (albumArtists.length ? joinNames(albumArtists) : ''),
      album: c.album || '',
      no: c.trackNumber ?? c.track?.no ?? 0,
      disc: c.discNumber ?? c.disk?.no ?? 1,
      year: c.year || c.originalYear || 0,
      genre: genre || folderGenre(rel),
      duration: format.duration || 0,
      fmt, kbps, bits: format.bitsPerSample || 0, sr: format.sampleRate || 0, lossless,
    };
  } catch (e) {
    scan.errors++; scan.lastError = `${rel}: ${e.message}`;
    return { ...base, title: path.basename(abs, path.extname(abs)), artist: '', albumArtist: '', album: '', duration: 0, fmt: formatOf(path.extname(abs).toLowerCase()), err: String(e.message).slice(0, 200) };
  }
}

async function runScan(force = false) {
  if (scan.running) return false;
  scan = { running: true, full: !!force, done: 0, found: 0, errors: 0, startedAt: Date.now(), lastError: null };
  console.log(`[scan] starting in ${MUSIC_DIR}`);
  const old = lib.tracks;
  const next = {};
  const pending = new Set();
  let lastPartial = 0;
  const cdgs = new Set();   // karaoke graphics files (path without extension, lowercase)
  const firstScan = !Object.keys(old).length;
  try {
    await fsp.access(MUSIC_DIR);
    for await (const abs of walk(MUSIC_DIR, cdgs)) {
      scan.found++;
      const job = (async () => {
        const st = await fsp.stat(abs);
        const id = hash(path.relative(MUSIC_DIR, abs));
        const prev = old[id];
        next[id] = prev && !force && prev.rv === READ_VERSION && prev.size === st.size && prev.mtime === Math.floor(st.mtimeMs) ? prev : await readTrack(abs, st);
        scan.done++;
      })().catch((e) => { scan.errors++; scan.lastError = e.message; scan.done++; });
      pending.add(job);
      job.finally(() => pending.delete(job));
      if (pending.size >= CONCURRENCY) await Promise.race(pending);
      // Show music as it is found, but only on the very first scan: rebuilding the view of 170k songs
      // takes long enough to stall requests, so later rescans publish once at the end.
      if (firstScan && scan.done - lastPartial >= 5000) {
        lastPartial = scan.done;
        lib.tracks = { ...old, ...next }; buildView();
        await saveJSON(LIB_FILE, lib).catch(() => {});
      }
    }
    await Promise.all(pending);
    // Karaoke: a song with a .cdg file of the same name next to it has on-screen lyrics graphics.
    for (const t of Object.values(next)) {
      const has = cdgs.has(t.path.slice(0, -path.extname(t.path).length).toLowerCase());
      if (has) t.cdg = true; else delete t.cdg;
    }
    lib = { scannedAt: Date.now(), tracks: next };
    buildView();
    await saveJSON(LIB_FILE, lib);
    console.log(`[scan] done: ${scan.found} files, ${scan.errors} errors, ${((Date.now() - scan.startedAt) / 1000).toFixed(1)}s`);
  } catch (e) {
    scan.lastError = e.message;
    console.error('[scan] failed:', e.message);
  } finally {
    scan.running = false;
  }
}

// ---------------------------------------------------------------- covers
const coverInFlight = new Map();
async function getCover(albumId) {
  const cached = path.join(COVER_DIR, albumId);
  try { return { file: cached, type: (await fsp.readFile(cached + '.type', 'utf8')) }; } catch {}
  try { await fsp.access(cached + '.none'); return null; } catch {}
  if (coverInFlight.has(albumId)) return coverInFlight.get(albumId);
  const p = (async () => {
    const album = view?.albums.get(albumId);
    if (!album) return null;
    let data = null, type = null;
    // 1) image file in the album folder
    try {
      const files = await fsp.readdir(path.join(MUSIC_DIR, album.dir));
      const imgs = files.filter((f) => IMG_EXT.includes(path.extname(f).toLowerCase()));
      const pick = imgs.find((f) => COVER_NAMES.includes(path.basename(f, path.extname(f)).toLowerCase())) || imgs[0];
      if (pick) {
        data = await fsp.readFile(path.join(MUSIC_DIR, album.dir, pick));
        const ext = path.extname(pick).toLowerCase();
        type = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      }
    } catch {}
    // 2) embedded artwork
    if (!data) {
      for (const tid of album.tracks.slice(0, 3)) {
        try {
          const { common } = await parseFile(path.join(MUSIC_DIR, lib.tracks[tid].path), { duration: false });
          const pic = selectCover(common.picture);
          if (pic) { data = Buffer.from(pic.data); type = pic.format?.includes('/') ? pic.format : 'image/jpeg'; break; }
        } catch {}
      }
    }
    if (!data) { await fsp.writeFile(cached + '.none', ''); return null; }
    await fsp.writeFile(cached, data);
    await fsp.writeFile(cached + '.type', type);
    return { file: cached, type };
  })().finally(() => coverInFlight.delete(albumId));
  coverInFlight.set(albumId, p);
  return p;
}

// ---------------------------------------------------------------- http helpers
function send(res, code, body, headers = {}) {
  res.writeHead(code, headers);
  res.end(body);
}
function json(req, res, data, code = 200) {
  const body = Buffer.from(JSON.stringify(data));
  send(res, code, body, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
}
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > 1e6) throw new Error('body too large'); chunks.push(c); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}
const acceptsGzip = (req) => /\bgzip\b/.test(req.headers['accept-encoding'] || '');

const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

async function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Forbidden');
  try {
    const data = await fsp.readFile(file);
    send(res, 200, data, { 'Content-Type': STATIC_TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  } catch { send(res, 404, 'Not found'); }
}

async function stream(req, res, id) {
  const t = lib.tracks[id];
  if (!t) return send(res, 404, 'No such track');
  const abs = path.join(MUSIC_DIR, t.path);
  const ext = path.extname(abs).toLowerCase();

  if (!NATIVE[ext]) {
    // transcode to MP3 on the fly
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' });
    const ff = spawn('ffmpeg', ['-v', 'error', '-i', abs, '-map', '0:a:0', '-vn', '-c:a', 'libmp3lame', '-b:a', '256k', '-f', 'mp3', 'pipe:1']);
    ff.stdout.pipe(res);
    ff.on('error', () => res.destroy());
    req.on('close', () => ff.kill('SIGKILL'));
    return;
  }

  let st;
  try { st = await fsp.stat(abs); } catch { return send(res, 404, 'File missing on NAS'); }
  const headers = { 'Content-Type': NATIVE[ext], 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600' };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0, end = st.size - 1, code = 200;
  if (range) {
    if (range[1] === '' && range[2] !== '') { start = Math.max(0, st.size - Number(range[2])); }
    else { start = Number(range[1] || 0); if (range[2]) end = Math.min(end, Number(range[2])); }
    if (start > end || start >= st.size) return send(res, 416, '', { 'Content-Range': `bytes */${st.size}` });
    code = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(code, headers);
  if (req.method === 'HEAD') return res.end();
  const rs = fs.createReadStream(abs, { start, end });
  rs.pipe(res);
  rs.on('error', () => res.destroy());
  req.on('close', () => rs.destroy());
}

// ---------------------------------------------------------------- routes
const newId = () => crypto.randomBytes(6).toString('hex');
const validTracks = (ids) => (Array.isArray(ids) ? ids.filter((i) => typeof i === 'string' && lib.tracks[i]) : []);

async function api(req, res, parts) {
  const [, , what, id, sub] = parts; // '', 'api', what, id, sub
  const m = req.method;

  if (what === 'library' && m === 'GET') {
    if (!view) buildView();
    if (req.headers['if-none-match'] === view.etag) return send(res, 304, '');
    const gz = acceptsGzip(req);
    return send(res, 200, gz ? view.gz : view.raw, {
      'Content-Type': 'application/json; charset=utf-8', 'ETag': view.etag, 'Cache-Control': 'no-cache',
      ...(gz ? { 'Content-Encoding': 'gzip' } : {}), 'Vary': 'Accept-Encoding',
    });
  }
  if (what === 'status' && m === 'GET') {
    return json(req, res, { ...scan, musicDir: MUSIC_DIR, tracks: Object.keys(lib.tracks).length, scannedAt: lib.scannedAt });
  }

  if (what === 'track' && id && m === 'GET') {
    const t = lib.tracks[id];
    return t ? json(req, res, t) : json(req, res, { error: 'not found' }, 404);
  }
  if (what === 'stream' && id && (m === 'GET' || m === 'HEAD')) return stream(req, res, id);
  if (what === 'lyrics' && id && m === 'GET') {
    if (!lib.tracks[id]) return json(req, res, { error: 'not found' }, 404);
    return json(req, res, await lyrics.get(id));
  }
  if (what === 'cdg' && id && m === 'GET') {
    const t = lib.tracks[id];
    if (!t?.cdg) return send(res, 404, 'No karaoke graphics');
    const base = path.join(MUSIC_DIR, t.path.slice(0, -path.extname(t.path).length));
    for (const ext of ['.cdg', '.CDG', '.Cdg']) {
      try { return send(res, 200, await fsp.readFile(base + ext), { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, max-age=86400' }); } catch {}
    }
    return send(res, 404, 'Karaoke graphics file missing');
  }
  if (what === 'videos' || what === 'video') return videos.handle(req, res, what, id, sub, { json, send });
  if (what === 'charts' && m === 'GET') {
    const q = Object.fromEntries(new URL(req.url, 'http://x').searchParams);
    try { return json(req, res, await charts.get(q)); }
    catch (e) { return json(req, res, { error: e.message }, e.status || 502); }
  }

  if (what === 'cover' && id && m === 'GET') {
    const c = await getCover(id);
    if (!c) return send(res, 404, '', { 'Cache-Control': 'public, max-age=3600' });
    const data = await fsp.readFile(c.file);
    return send(res, 200, data, { 'Content-Type': c.type, 'Cache-Control': 'public, max-age=604800' });
  }

  // ---- per-user data
  const me = req.user.name;
  // A page loaded for another account (someone signed in as a different user in another tab)
  // must not write its state into this account.
  const pageUser = req.headers['x-nasify-user'];
  if (m !== 'GET' && pageUser && pageUser !== me) return json(req, res, { error: 'signed in as a different user', user: me }, 409);
  const user = userData(me);
  const saveUser = () => saveUserData(me);

  if (what === 'user' && m === 'GET') {
    return json(req, res, { name: me, admin: req.user.admin, accents: ACCENTS, ...user });
  }
  if (what === 'prefs' && m === 'PATCH') {
    Object.assign(user.prefs, cleanPrefs(await readBody(req)));
    saveUser();
    return json(req, res, user.prefs);
  }
  if (what === 'player' && m === 'PUT') {
    const b = await readBody(req);
    const ids = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === 'string' && lib.tracks[x]).slice(0, 2000) : []);
    user.player = {
      queue: ids(b.queue), original: b.original ? ids(b.original) : null, manual: ids(b.manual),
      index: Number.isInteger(b.index) ? b.index : -1, pos: Number(b.pos) || 0,
      context: b.context && typeof b.context.type === 'string' ? { type: String(b.context.type).slice(0, 20), id: String(b.context.id).slice(0, 40) } : null,
      updated: Date.now(),
    };
    saveUser();
    return json(req, res, { ok: true, updated: user.player.updated });
  }
  if (what === 'me' && id === 'password' && m === 'POST') {
    const b = await readBody(req);
    if (!auth.store.verify(me, b.current)) return json(req, res, { error: 'Your current password is wrong.' }, 403);
    try { auth.store.setPassword(me, String(b.next || '')); } catch (e) { return json(req, res, { error: e.message }, 400); }
    res.setHeader('Set-Cookie', auth.makeCookie(req, me)); // stay signed in here; other devices are signed out
    return json(req, res, { ok: true });
  }

  if (what === 'liked' && id && (m === 'PUT' || m === 'DELETE')) {
    user.liked = user.liked.filter((x) => x !== id);
    if (m === 'PUT' && lib.tracks[id]) user.liked.unshift(id);
    saveUser();
    return json(req, res, { liked: user.liked });
  }
  if (what === 'played' && id && m === 'POST') {
    if (!lib.tracks[id]) return json(req, res, { error: 'not found' }, 404);
    user.recent = [{ id, at: Date.now() }, ...user.recent.filter((r) => r.id !== id)].slice(0, 200);
    user.plays[id] = (user.plays[id] || 0) + 1;
    saveUser();
    return json(req, res, { ok: true });
  }

  if (what === 'playlists') {
    if (!id && m === 'POST') {
      const b = await readBody(req);
      const pl = { id: newId(), name: String(b.name || 'My Playlist').slice(0, 100), tracks: validTracks(b.tracks), created: Date.now() };
      user.playlists.unshift(pl); saveUser();
      return json(req, res, pl, 201);
    }
    const pl = user.playlists.find((p) => p.id === id);
    if (!pl) return json(req, res, { error: 'not found' }, 404);
    if (m === 'DELETE') { user.playlists = user.playlists.filter((p) => p !== pl); saveUser(); return json(req, res, { ok: true }); }
    if (m === 'PATCH') {
      const b = await readBody(req);
      if (typeof b.name === 'string') pl.name = b.name.slice(0, 100) || pl.name;
      if (Array.isArray(b.tracks)) pl.tracks = validTracks(b.tracks);
      if (sub === 'add' || Array.isArray(b.add)) pl.tracks.push(...validTracks(b.add).filter((t) => !pl.tracks.includes(t)));
      saveUser();
      return json(req, res, pl);
    }
  }

  // ---- admin: library, duplicates
  if (what === 'admin' || what === 'rescan') {
    if (!req.user.admin) return json(req, res, { error: 'Admins only.' }, 403);
    if (what === 'rescan' && m === 'POST') { runScan(); return json(req, res, { ok: true }); }
    if (id === 'overview' && m === 'GET') return json(req, res, { ...adminOverview(), scan: { ...scan }, musicDir: MUSIC_DIR, scannedAt: lib.scannedAt,
      lyricsOnline: adminCfg.lyricsOnline !== false, chartsOnline: adminCfg.chartsOnline !== false, videos: videos.status() });
    if (id === 'settings' && m === 'POST') {
      const b = await readBody(req);
      if (typeof b.lyricsOnline === 'boolean') adminCfg.lyricsOnline = b.lyricsOnline;
      if (typeof b.chartsOnline === 'boolean') adminCfg.chartsOnline = b.chartsOnline;
      await saveAdmin();
      return json(req, res, { ok: true, lyricsOnline: adminCfg.lyricsOnline, chartsOnline: adminCfg.chartsOnline });
    }
    if (id === 'rescan' && m === 'POST') {
      const b = await readBody(req).catch(() => ({}));
      const busy = scan.running;
      if (!busy) runScan(!!b.full).then(() => videos.scan(!!b.full));
      return json(req, res, { ok: true, started: !busy });
    }
    if (id === 'errors' && m === 'GET') {
      return json(req, res, Object.values(lib.tracks).filter(trackFailed).map((t) => ({ path: t.path, error: !t.size ? 'Empty file (0 bytes) - not shown in the library' : t.err || 'Could not read the tags (unsupported or damaged file)' }))
        .sort((x, y) => x.path.localeCompare(y.path)));
    }
    if (id === 'duplicates' && m === 'GET') {
      const url = new URL(req.url, 'http://x');
      const q = norm(url.searchParams.get('q') || '');
      const list = adminOverview().dupes.filter((d) => !q || norm(`${d.artist} ${d.name}`).includes(q));
      return json(req, res, { total: list.length, albums: list.slice(0, Number(url.searchParams.get('limit')) || 100),
        hidden: adminCfg.hidden.map((k) => ({ key: k, files: Object.values(lib.tracks).filter((t) => isHiddenTrack(t, new Set([k]))).length })) });
    }
    if (id === 'duplicates.csv' && m === 'GET') return duplicatesCSV(req, res);
    if (id === 'pin' && m === 'POST') {
      const b = await readBody(req);
      if (!view?.albums.get(b.album)) return json(req, res, { error: 'No such album.' }, 404);
      if (b.key) adminCfg.pinned[b.album] = String(b.key); else delete adminCfg.pinned[b.album];
      await saveAdmin(); buildView();
      return json(req, res, { ok: true });
    }
    if (id === 'hide' && m === 'POST') {
      const b = await readBody(req);
      const key = String(b.key || '');
      if (!key || key.startsWith('/') || key.split(path.sep).includes('..')) return json(req, res, { error: 'Bad folder.' }, 400);
      adminCfg.hidden = adminCfg.hidden.filter((k) => k !== key);
      if (b.hidden) adminCfg.hidden.push(key);
      await saveAdmin(); buildView();
      return json(req, res, { ok: true });
    }
    return json(req, res, { error: 'not found' }, 404);
  }

  // ---- admin: manage accounts
  if (what === 'users') {
    const target = (id || '').toLowerCase();
    if (!req.user.admin) return json(req, res, { error: 'Admins only.' }, 403);
    try {
      if (!id && m === 'GET') {
        return json(req, res, auth.store.list().map((u) => {
          const d = userData(u.name);
          return { ...u, playlists: d.playlists.length, liked: d.liked.length, plays: Object.values(d.plays || {}).reduce((s, n) => s + n, 0), quality: d.prefs?.quality };
        }));
      }
      if (!id && m === 'POST') {
        const b = await readBody(req);
        const name = auth.store.add(b.name, String(b.password || ''), !!b.admin);
        return json(req, res, { name }, 201);
      }
      if (id && m === 'PATCH') {
        const b = await readBody(req);
        if (typeof b.admin === 'boolean') {
          if (target === me && !b.admin) throw new Error("You can't remove your own admin rights.");
          auth.store.setAdmin(id, b.admin);
        }
        if (b.password != null) auth.store.setPassword(id, String(b.password));
        if (b.signOut) auth.store.signOutEverywhere(id);
        return json(req, res, { ok: true });
      }
      if (id && m === 'DELETE') {
        if (target === me) throw new Error("You can't delete your own account.");
        auth.store.remove(id);
        userCache.delete(target);
        await fsp.rm(userPath(target), { force: true });
        return json(req, res, { ok: true });
      }
    } catch (e) { return json(req, res, { error: e.message }, 400); }
  }
  return json(req, res, { error: 'not found' }, 404);
}

// ---------------------------------------------------------------- admin report
// Files whose tags couldn't be read (older scans didn't record the error, so recognise them by what a failed read leaves).
const trackFailed = (t) => !t.size || !!t.err || (t.rv && !t.duration && !t.artist && !t.album && !t.kbps && !t.sr);
let adminStats = null;   // cached per view build
// The copy of an album that stays: the admin's pin, else the best average quality, else the most songs.
function keptEdition(albumId, eds) {
  const pin = eds.findIndex((e) => e.key === adminCfg.pinned[albumId]);
  if (pin >= 0) return pin;
  let best = 0, bs = -Infinity;
  const most = Math.max(...eds.map((e) => e.songs));
  eds.forEach((e, i) => {
    if (e.songs < most * 0.75) return;
    const sc = e.ids.reduce((s, id) => s + qualityScore(lib.tracks[id]), 0) / e.ids.length + (e.songs / most) * 20;
    if (sc > bs) { bs = sc; best = i; }
  });
  return best;
}
function adminOverview() {
  if (adminStats) return adminStats;
  const all = Object.values(lib.tracks);
  const hidden = new Set(adminCfg.hidden);
  const formats = {};
  let bytes = 0, hiddenFiles = 0, failed = 0, shown = 0;
  for (const t of all) {
    bytes += t.size || 0;
    if (isHiddenTrack(t, hidden)) hiddenFiles++; else if (t.size > 0) shown++;
    if (trackFailed(t)) { failed++; continue; }
    const g = qualityGroup(t); const f = formats[g] || (formats[g] = { files: 0, bytes: 0 });
    f.files++; f.bytes += t.size || 0;
  }
  // folder -> number of albums in it (a compilation/list folder holds many)
  const folderAlbums = new Map();
  for (const t of all) { const d = path.dirname(t.path); let s = folderAlbums.get(d); if (!s) folderAlbums.set(d, (s = new Set())); s.add(t.albumId); }
  const dupes = [];
  let redundant = 0;
  for (const [albumId, eds] of albumEds) {
    if (eds.length < 2) continue;
    const a = view.albums.get(albumId); if (!a) continue;
    const keep = keptEdition(albumId, eds);
    const editions = eds.map((e, i) => {
      const ts = e.ids.map((id) => lib.tracks[id]);
      const labels = new Map(); for (const t of ts) { const l = qualityLabel(t); labels.set(l, (labels.get(l) || 0) + 1); }
      const size = ts.reduce((s, t) => s + (t.size || 0), 0);
      const dirs = new Set(ts.map((t) => path.dirname(t.path)));
      const shared = [...dirs].some((d) => (folderAlbums.get(d)?.size || 0) > 1);
      return { key: e.key, songs: e.songs, files: ts.length, bytes: size, quality: [...labels.entries()].sort((x, y) => y[1] - x[1]).map(([l]) => l).slice(0, 2).join(' + '),
               kept: i === keep, pinned: adminCfg.pinned[albumId] === e.key, shared };
    });
    const extra = editions.filter((e) => !e.kept).reduce((s, e) => s + e.bytes, 0);
    redundant += extra;
    dupes.push({ id: albumId, name: a.name, artist: a.artist, year: a.year, copies: eds.length, redundantBytes: extra, editions });
  }
  dupes.sort((x, y) => y.redundantBytes - x.redundantBytes);
  adminStats = {
    tracks: shown, hiddenFiles, albums: view.albums.size, artists: view.artistCount,
    bytes, formats, failed, albumsWithCopies: dupes.length, redundantBytes: redundant, dupes,
  };
  return adminStats;
}
// Every file in a non-default copy of an album, for deleting on the NAS by hand.
function duplicatesCSV(req, res) {
  const { dupes } = adminOverview();
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['artist', 'album', 'kept copy (folder)', 'duplicate copy (folder)', 'duplicate file', 'quality', 'size MB', 'folder also holds other albums'].map(cell).join(',')];
  for (const d of dupes) {
    const kept = d.editions.find((e) => e.kept);
    for (const e of d.editions) {
      if (e.kept) continue;
      for (const id of albumEds.get(d.id).find((x) => x.key === e.key).ids) {
        const t = lib.tracks[id];
        rows.push([d.artist, d.name, kept.key, e.key, t.path, qualityLabel(t), ((t.size || 0) / 1048576).toFixed(1), e.shared ? 'yes - check before deleting' : 'no'].map(cell).join(','));
      }
    }
  }
  return send(res, 200, '﻿' + rows.join('\r\n'), {
    'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="nasify-duplicate-albums.csv"', 'Cache-Control': 'no-store',
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/');
    const p = url.pathname;

    // ---- open routes: login page and what it needs
    if (p === '/login' && req.method === 'GET') {
      if (auth.sessionUser(req)) return send(res, 302, '', { Location: './' });
      return serveStatic(req, res, '/login.html');
    }
    if (p === '/login' && req.method === 'POST') {
      const b = await readBody(req).catch(() => ({}));
      const r = auth.login(req, b.username, b.password);
      if (!r.ok) return json(req, res, { error: r.error }, r.status);
      res.setHeader('Set-Cookie', r.cookie);
      return json(req, res, { ok: true });
    }
    if (p === '/logout') {
      res.setHeader('Set-Cookie', auth.logoutCookie(req));
      return send(res, 302, '', { Location: 'login' });
    }
    if (p === '/icon.svg') return serveStatic(req, res, p);

    // ---- everything else needs a session
    req.user = auth.sessionUser(req);
    if (!req.user) {
      if (parts[1] === 'api') return json(req, res, { error: 'login required' }, 401);
      // relative redirect keeps the /music/ prefix the proxy adds
      return send(res, 302, '', { Location: p.split('/').length > 2 ? '../'.repeat(p.split('/').length - 2) + 'login' : 'login', 'Cache-Control': 'no-store' });
    }
    if (parts[1] === 'api') return await api(req, res, parts);
    return await serveStatic(req, res, p);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(req, res, { error: e.message }, 500); else res.destroy();
  }
});

if (Object.keys(lib.tracks).length) buildView();
// Apache keeps connections to us open and reuses them; keep them open longer than it does,
// so a request never lands on a connection we are just closing (that showed up as 502 errors).
server.keepAliveTimeout = 120000;
server.headersTimeout = 125000;
server.listen(PORT, HOST, () => {
  if (!auth.store.count()) console.warn('[auth] No accounts yet: create one with `node users.js add <name> --admin` (sudo nasify-user add <name> --admin on the server).');
  console.log(`Nasify on http://${HOST}:${PORT}  (music: ${MUSIC_DIR}, ${Object.keys(lib.tracks).length} tracks cached)`);
  const scanAll = () => runScan().then(() => videos.scan());
  scanAll();
  if (RESCAN_HOURS > 0) setInterval(scanAll, RESCAN_HOURS * 3600e3).unref();
});
