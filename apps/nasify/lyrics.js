// Lyrics for a track, from (in order): a .lrc file next to it, lyrics embedded in its tags,
// or LRCLIB (https://lrclib.net, a free open lyrics database) when online lookup is allowed.
// Only artist / title / album / length are sent to LRCLIB. Results are cached in DATA_DIR/lyrics.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parseFile } from 'music-metadata';

const MISS_RETRY_DAYS = 30;
const CACHE_VERSION = 1;

// "[01:23.45]line" (several time tags per line allowed) -> [[ms, text], ...]
export function parseLRC(text) {
  const out = [];
  let offset = 0;
  for (const raw of String(text).split(/\r?\n/)) {
    const off = raw.match(/^\[offset:\s*([+-]?\d+)\]/i);
    if (off) { offset = Number(off[1]); continue; }
    const tags = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
    if (!tags.length) continue;
    const line = raw.replace(/\[[^\]]*\]/g, '').trim();
    for (const t of tags) {
      const frac = t[3] ? Number(t[3].padEnd(3, '0')) : 0;
      out.push([Number(t[1]) * 60000 + Number(t[2]) * 1000 + frac - offset, line]);
    }
  }
  return out.sort((a, b) => a[0] - b[0]);
}

// "01 - Hells Bells (2003 Remaster)" -> "Hells Bells"
const cleanTitle = (s) => String(s || '').replace(/\s*[([{][^)\]}]*(remaster|version|edit|mono|stereo|mix|live|bonus|explicit|deluxe|single)[^)\]}]*[)\]}]/gi, '')
  .replace(/^\d+[\s.\-_)]+/, '').replace(/^.+? - (?=.)/, (m) => (m.length < 40 ? '' : m)).trim();
const cleanArtist = (s) => String(s || '').split(/\s+(?:feat\.?|ft\.?|featuring|&|with|x)\s+|\s*[,;]\s*/i)[0].trim();

export function createLyrics({ dataDir, musicDir, getTrack, onlineAllowed }) {
  const dir = path.join(dataDir, 'lyrics');
  fs.mkdirSync(dir, { recursive: true });
  const inflight = new Map();

  async function fromFiles(t) {
    const abs = path.join(musicDir, t.path);
    // 1) sidecar .lrc / .txt
    for (const ext of ['.lrc', '.LRC', '.txt']) {
      try {
        const text = await fsp.readFile(abs.slice(0, -path.extname(abs).length) + ext, 'utf8');
        const synced = parseLRC(text);
        if (synced.length) return { source: 'file', synced, plain: null };
        if (ext === '.txt' && text.trim().length > 40) return { source: 'file', synced: null, plain: text.trim() };
      } catch {}
    }
    // 2) embedded tags (ID3 USLT/SYLT, Vorbis LYRICS, MP4 ©lyr)
    try {
      const { common } = await parseFile(abs, { skipCovers: true, duration: false });
      for (const l of common.lyrics || []) {
        if (l.syncText?.length && l.syncText.some((x) => x.timestamp != null)) {
          return { source: 'embedded', synced: l.syncText.filter((x) => x.timestamp != null).map((x) => [x.timestamp, x.text.trim()]), plain: null };
        }
        const text = l.text || (typeof l === 'string' ? l : '');
        if (text && parseLRC(text).length) return { source: 'embedded', synced: parseLRC(text), plain: null };
        if (text && text.trim().length > 20) return { source: 'embedded', synced: null, plain: text.trim() };
      }
    } catch {}
    return null;
  }

  async function fromLrclib(t) {
    const title = cleanTitle(t.title), artist = cleanArtist(t.artist || t.albumArtist);
    if (!title || !artist) return null;
    const url = `https://lrclib.net/api/search?track_name=${encodeURIComponent(title)}&artist_name=${encodeURIComponent(artist)}`;
    const r = await fetch(url, { headers: { 'User-Agent': 'Nasify/1.0 (self-hosted music player)' }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`lrclib ${r.status}`);
    const list = await r.json();
    if (!Array.isArray(list) || !list.length) return null;
    // closest length wins; synced lyrics break ties
    const dur = t.duration || 0;
    const scored = list.map((x) => ({ x, d: dur && x.duration ? Math.abs(x.duration - dur) : 30 }))
      .filter(({ d }) => d <= 15 || !dur)
      .sort((a, b) => a.d - b.d || (b.x.syncedLyrics ? 1 : 0) - (a.x.syncedLyrics ? 1 : 0));
    const best = scored[0]?.x;
    if (!best) return null;
    if (best.instrumental) return { source: 'lrclib', instrumental: true, synced: null, plain: null };
    const synced = best.syncedLyrics ? parseLRC(best.syncedLyrics) : null;
    return { source: 'lrclib', synced: synced?.length ? synced : null, plain: best.plainLyrics || null };
  }

  async function lookup(id) {
    const t = getTrack(id);
    if (!t) return null;
    const file = path.join(dir, `${id}.json`);
    let cached = null;
    try { cached = JSON.parse(await fsp.readFile(file, 'utf8')); } catch {}
    if (cached && cached.v === CACHE_VERSION && (cached.found || Date.now() - cached.at < MISS_RETRY_DAYS * 86400e3 || !onlineAllowed())) {
      if (cached.found) return cached.data;
      if (!onlineAllowed() || cached.online) return { source: null };
    }
    const local = await fromFiles(t);
    if (local) return local;   // local files are re-read every time, so edits show up
    if (!onlineAllowed()) return { source: null };
    let found = null;
    try { found = await fromLrclib(t); }
    catch (e) { console.warn(`[lyrics] lookup failed for ${t.artist} - ${t.title}: ${e.message}`); return { source: null, error: 'Lyrics lookup is unavailable right now.' }; }
    await fsp.writeFile(file, JSON.stringify({ v: CACHE_VERSION, at: Date.now(), online: true, found: !!found, data: found })).catch(() => {});
    return found || { source: null };
  }

  return {
    get(id) {
      if (inflight.has(id)) return inflight.get(id);
      const p = lookup(id).finally(() => inflight.delete(id));
      inflight.set(id, p);
      return p;
    },
  };
}
