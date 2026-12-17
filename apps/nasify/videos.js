// Videos section: indexes one folder of music videos, concerts and documentaries, and streams them
// in a form the browser can play:
//   direct     MP4/WebM the browser plays as-is (served with byte ranges)
//   remux      H.264/HEVC in MKV/AVI/TS: video copied untouched, audio converted to AAC, sent as fragmented MP4
//   transcode  MPEG-1/2 (DVDs, old .mpg clips), Xvid/DivX, old Windows/QuickTime codecs: converted to VP9 + Opus WebM on the fly
// The server's ffmpeg (ffmpeg-free) can't decode or encode H.264/HEVC: those are only remuxed, never transcoded,
// and ffprobe can't read them at all, so they are probed by parsing `ffmpeg -i` instead.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';

const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi', '.mpg', '.mpeg', '.ts', '.m2ts', '.wmv', '.flv', '.vob']);
const DIRECT_CONTAINER = new Set(['.mp4', '.m4v', '.mov', '.webm']);
const COPY_VIDEO = new Set(['h264', 'hevc', 'vp9', 'av1']);
const BROWSER_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis']);
// codecs this server's ffmpeg can decode (for transcoding and thumbnails)
const DECODABLE = new Set(['mpeg1video', 'mpeg2video', 'mpeg4', 'msmpeg4v3', 'msmpeg4v2', 'msmpeg4v1', 'mjpeg', 'vp8', 'vp9', 'av1', 'theora',
  'svq1', 'svq3', 'wmv1', 'wmv2', 'h263', 'flv1', 'cinepak', 'dvvideo', 'indeo3', 'indeo5', 'rv10', 'rv20']);
// audio this server's ffmpeg can decode (E-AC3 is missing: it is passed through untouched instead)
const AUDIO_DECODABLE = /^(aac|mp3|mp2|mp1|ac3|dts|flac|opus|vorbis|truehd|alac|wmav1|wmav2|pcm_.*|adpcm_.*)$/;
const MAX_TRANSCODES = 2, MAX_REMUX = 4;
const SHORT = 15 * 60;   // under 15 minutes: a music video; longer: a concert or film
const INDEX_VERSION = 3;

const stemOf = (rel) => path.basename(rel, path.extname(rel));   // keeps the case of .MPG etc.
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);

function ffprobe(file) {
  return new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
      { timeout: 60000, maxBuffer: 8e6 }, (err, out) => {
        let j = null;
        try { j = JSON.parse(out); } catch {}
        resolve(j?.streams?.length ? j : null);
      });
  });
}
// Fallback for files ffprobe gives up on (anything H.264 here): read the stream list `ffmpeg -i` prints.
//   Duration: 00:48:58.08, start: 0.000000, bitrate: 1996 kb/s
//   Stream #0:0: Video: h264 (High), none(progressive), 832x464, SAR 1:1 DAR 52:29, 25 fps
//   Stream #0:1(eng): Audio: ac3, 48000 Hz, 5.1(side), fltp, 384 kb/s (default)
export function ffmpegInfo(file) {
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-hide_banner', '-nostdin', '-i', file], { timeout: 60000, maxBuffer: 8e6 }, (err, out, errOut) => {
      const text = String(errOut || '');
      const d = text.match(/Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)/);
      const streams = [];
      for (const m of text.matchAll(/Stream #\d+:\d+[^:]*: (Video|Audio): ([a-z0-9_]+)(?: \(([^)]*)\))?([^\n]*)/g)) {
        const rest = m[4];
        if (m[1] === 'Video') {
          const wh = rest.match(/, (\d{2,5})x(\d{2,5})/);
          const pf = rest.match(/^[^,]*,\s*([a-z0-9_]+)(?:\(([^)]*)\))?/) ;
          streams.push({ codec_type: 'video', codec_name: m[2], profile: m[3] || '', width: wh ? +wh[1] : 0, height: wh ? +wh[2] : 0,
            pix_fmt: pf?.[1] && pf[1] !== 'none' ? pf[1] : '', field_order: /progressive/.test(pf?.[2] || '') ? 'progressive' : /top|bottom|tff|bff/.test(pf?.[2] || '') ? 'tt' : '',
            disposition: { attached_pic: /attached pic/.test(rest) ? 1 : 0 } });
        } else {
          const ch = rest.match(/, (mono|stereo|[\d.]+)(?:\([^)]*\))?,/);
          streams.push({ codec_type: 'audio', codec_name: m[2], channels: ch ? (ch[1] === 'mono' ? 1 : ch[1] === 'stereo' ? 2 : Math.round(parseFloat(ch[1]) + 0.5)) : 2 });
        }
      }
      if (!streams.length) return resolve(null);
      resolve({ format: { duration: d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : 0 }, streams });
    });
  });
}

// Release names to readable titles:
// "BBC.Classic.Albums.2016.The.Beach.Boys.Pet.Sounds.720p.HDTV.x264.AAC.MVGroup.org" -> "BBC Classic Albums The Beach Boys Pet Sounds" (2016)
// "ShaniaTwain-ManIFeelLikeAWoman" -> "Shania Twain - Man I Feel Like A Woman"
const JUNK = /^(480p|576p|720p|1080p|2160p|4k|uhd|hdtv|pdtv|dvb|dvdrip|dvd|dvd5|dvd9|dvdr|mdvdr|web|webrip|web-dl|bdrip|bluray|brrip|remux|x264|x265|h264|h265|hevc|xvid|divx|10bit|pal|ntsc|complete|proper|aac|aac5\.1|ac3|dts|mp3|pcm|5\.1|2\.0|mvgroup|hsbs|extended|yts\.\w+)$/i;
export function cleanTitle(raw) {
  let s = raw.replace(/\[[^\]]*\]/g, ' ').replace(/\{[^}]*\}/g, ' ');
  let year = 0;
  const ym = s.match(/(?:^|[\s.(_-])((?:19|20)\d\d)(?=$|[\s.)_-])/);
  if (ym) year = Number(ym[1]);
  if (!/\s/.test(s.trim()) || (s.match(/\./g) || []).length > 2) s = s.replace(/[._]/g, ' ');
  const words = s.split(/\s+/).filter(Boolean);
  const cut = words.findIndex((w, i) => i > 0 && JUNK.test(w.replace(/[()]/g, '')));
  let t = (cut > 0 ? words.slice(0, cut) : words).join(' ');
  t = t.replace(/\(\s*(?:19|20)\d\d\s*\)/g, '').replace(/\s*-\s*[A-Za-z0-9]+$/, (m) => (/[a-z]/.test(m) && m.length > 6 ? m : m.length <= 6 ? '' : m));
  if (year && cut > 0) t = t.replace(new RegExp(`\\s${year}(?![)\\w])`), ' ');
  // CamelCase with no spaces (ShaniaTwain-ManIFeelLikeAWoman)
  t = t.split(/\s*-\s*/).map((p) => (/\s/.test(p) ? p : p.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2'))).join(' - ');
  if (t === t.toUpperCase() && /[A-Z]{3}/.test(t)) t = t.toLowerCase().replace(/(^|[\s(-])(\w)/g, (m, a, b) => a + b.toUpperCase()).replace(/'(\w)\b/g, (m) => m.toLowerCase());
  t = t.replace(/\s{2,}/g, ' ').replace(/^[\s-]+|[\s-]+$/g, '').trim();
  return { title: t || raw, year };
}

function srtToVtt(text, offset = 0) {
  const ts = (h, m, sec, ms) => Number(h) * 3600 + Number(m) * 60 + Number(sec) + Number(String(ms).padEnd(3, '0')) / 1000;
  const out = (t) => {
    t = Math.max(0, t);
    const hh = Math.floor(t / 3600), mm = Math.floor((t % 3600) / 60);
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${(t % 60).toFixed(3).padStart(6, '0')}`;
  };
  const cues = [];
  for (const block of text.replace(/^﻿/, '').replace(/\r/g, '').split(/\n{2,}/)) {
    const m = block.match(/(\d+):(\d\d):(\d\d)[,.](\d{1,3})\s*-->\s*(\d+):(\d\d):(\d\d)[,.](\d{1,3})[^\n]*\n([\s\S]*)/);
    if (!m) continue;
    const start = ts(m[1], m[2], m[3], m[4]) - offset, end = ts(m[5], m[6], m[7], m[8]) - offset;
    if (end <= 0 || !m[9].trim()) continue;   // already over when playback starts here
    cues.push(`${out(start)} --> ${out(end)}\n${m[9].trim()}`);
  }
  return 'WEBVTT\n\n' + cues.join('\n\n') + '\n';
}

export function createVideos({ dataDir, videoDir }) {
  const FILE = path.join(dataDir, 'videos.json');
  const THUMBS = path.join(dataDir, 'video-thumbs');
  fs.mkdirSync(THUMBS, { recursive: true });
  let idx = { v: INDEX_VERSION, scannedAt: 0, items: {}, probes: {} };
  try { const x = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (x.v === INDEX_VERSION) idx = x; } catch {}
  let state = { running: false, found: 0, done: 0, error: null };
  let active = { transcode: 0, remux: 0 };
  const thumbJobs = new Map();
  let thumbRunning = 0;
  const thumbWaiters = [];
  const thumbSlot = () => new Promise((resolve) => {
    const go = () => { thumbRunning++; resolve(() => { thumbRunning--; thumbWaiters.shift()?.(); }); };
    if (thumbRunning < 2) go(); else thumbWaiters.push(go);
  });
  const abs = (rel) => path.join(videoDir, rel);

  async function walk(dir, out) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name.startsWith('@')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p, out);
      else if (e.isFile()) out.push({ rel: path.relative(videoDir, p), ext: path.extname(e.name).toLowerCase() });
    }
  }

  async function probe(rel, force) {
    let st;
    try { st = await fsp.stat(abs(rel)); } catch { return null; }
    const prev = idx.probes[rel];
    if (!force && prev && prev.size === st.size && prev.mtime === Math.floor(st.mtimeMs)) return prev;
    const j = (await ffprobe(abs(rel))) || (await ffmpegInfo(abs(rel)));
    const v = j?.streams?.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
    const audios = (j?.streams || []).filter((s) => s.codec_type === 'audio');
    // the first audio track the server can convert; E-AC3-only files keep their audio untouched
    let ai = audios.findIndex((s) => AUDIO_DECODABLE.test(s.codec_name));
    const copyAudio = ai < 0 && audios.length > 0;
    if (ai < 0) ai = 0;
    const a = audios[ai];
    const r = { size: st.size, mtime: Math.floor(st.mtimeMs), dur: Number(j?.format?.duration) || 0,
      v: v?.codec_name || '', profile: v?.profile || '', w: v?.width || 0, h: v?.height || 0,
      interlaced: !!v?.field_order && !/progressive|unknown/.test(v.field_order), pix: v?.pix_fmt || '',
      a: a?.codec_name || '', ch: a?.channels || 0, ai, copyAudio, ok: !!j };
    idx.probes[rel] = r;
    return r;
  }

  function modeFor(ext, p) {
    if (!p.v) return 'none';
    const tenBit = /10/.test(p.pix) || /10/.test(p.profile);
    if (COPY_VIDEO.has(p.v)) {
      if (p.v === 'h264' && tenBit) return 'unsupported';   // browsers don't decode 10-bit H.264
      if (DIRECT_CONTAINER.has(ext) && (!p.a || BROWSER_AUDIO.has(p.a)) && (ext !== '.webm' || /vp|av1/.test(p.v))) return 'direct';
      return 'remux';
    }
    if (ext === '.webm' && p.v === 'vp8') return 'direct';
    return DECODABLE.has(p.v) ? 'transcode' : 'unsupported';
  }

  async function scan(force = false) {
    if (state.running) return;
    state = { running: true, found: 0, done: 0, error: null };
    try {
      await fsp.access(videoDir);
      const files = [];
      await walk(videoDir, files);
      const vids = files.filter((f) => VIDEO_EXT.has(f.ext));
      const imgs = files.filter((f) => /\.(jpe?g|png)$/i.test(f.rel));
      const srts = files.filter((f) => f.ext === '.srt');
      // DVD folders: one entry per title set (VTS_01_1.VOB, VTS_01_2.VOB ... played back to back); menus (_0) skipped
      const units = [];
      const dvd = new Map();
      for (const f of vids) {
        const m = f.ext === '.vob' && path.basename(f.rel).match(/^VTS_(\d\d)_(\d+)\.VOB$/i);
        if (f.ext === '.vob') {
          if (!m || m[2] === '0') continue;
          const key = path.join(path.dirname(f.rel), `VTS_${m[1]}`);
          if (!dvd.has(key)) dvd.set(key, []);
          dvd.get(key).push({ rel: f.rel, n: Number(m[2]) });
        } else units.push({ key: f.rel, files: [f.rel], ext: f.ext });
      }
      for (const [key, parts] of dvd) units.push({ key, files: parts.sort((a, b) => a.n - b.n).map((x) => x.rel), ext: '.vob', dvd: true });
      state.found = units.length;

      const items = {};
      const queue = [...units];
      const worker = async () => {
        for (let u; (u = queue.shift());) {
          const probes = [];
          for (const f of u.files) probes.push(await probe(f, force));
          state.done++;
          const p = probes[0];
          if (!p || !p.ok) continue;
          const dur = probes.reduce((s, x) => s + (x?.dur || 0), 0);
          if (u.dvd && dur < 60) continue;   // DVD menus, logos, trailers
          items[hash(u.key)] = { id: hash(u.key), key: u.key, files: u.files, ext: u.ext, dvd: !!u.dvd, dur,
            size: probes.reduce((s, x) => s + (x?.size || 0), 0), ...p, mode: modeFor(u.ext, p) };
        }
      };
      await Promise.all([1, 2, 3].map(worker));

      // Titles, collections, subtitles, poster images
      const perDir = new Map();
      for (const it of Object.values(items)) {
        const d = it.dvd ? path.dirname(path.dirname(it.key)) : path.dirname(it.key);   // folder holding VIDEO_TS
        if (!perDir.has(d)) perDir.set(d, []);
        perDir.get(d).push(it);
      }
      for (const [dir, list] of perDir) {
        list.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
        list.forEach((it, i) => {
          const stemTitle = cleanTitle(stemOf(it.key)).title;
          const dirName = /^DVD ?\d+$/i.test(path.basename(dir)) ? `${path.basename(path.dirname(dir))} ${path.basename(dir)}` : path.basename(dir);
          let c;
          if (it.dvd || (dir !== '.' && list.length === 1)) c = cleanTitle(dirName);
          else c = cleanTitle(stemOf(it.key));
          it.title = c.title;
          // several title sets of one DVD, or files named like "A5_t00": number them under the folder's name
          if (list.length > 1 && (it.dvd || (dir !== '.' && stemTitle.length < 12))) it.title = `${cleanTitle(dirName).title} (part ${i + 1})`;
          it.year = c.year || cleanTitle(dirName).year || 0;
          const top = it.key.split(path.sep)[0];
          it.collection = top !== it.key && perDirCount(perDir, top) > 1 ? cleanTitle(top).title : '';
          const am = it.dur < SHORT && !it.dvd && it.title.match(/^(.+?)\s+-\s+(.+)$/);
          if (am && /^\d{4}$/.test(am[1])) am.length = 0;
          if (am && am[2]) { it.artist = am[1]; it.song = am[2]; }
          it.kind = it.dur < SHORT ? 'clip' : 'long';
          const stem = stemOf(it.key).toLowerCase();
          const near = srts.filter((s) => { const sd = path.dirname(s.rel); return sd === path.dirname(it.key) || sd === path.join(path.dirname(it.key), 'Subs'); });
          it.subs = near.filter((s) => list.length === 1 || path.basename(s.rel).toLowerCase().startsWith(stem)).map((s) => s.rel);
          it.poster = imgs.find((im) => path.dirname(im.rel) === (it.dvd ? dir : path.dirname(it.key)) && (list.length === 1 || path.basename(im.rel).toLowerCase().startsWith(stem)))?.rel || '';
        });
      }
      idx = { v: INDEX_VERSION, scannedAt: Date.now(), items, probes: Object.fromEntries(Object.entries(idx.probes).filter(([k]) => vids.some((f) => f.rel === k))) };
      await fsp.writeFile(FILE + '.tmp', JSON.stringify(idx));
      await fsp.rename(FILE + '.tmp', FILE);
      console.log(`[videos] ${Object.keys(items).length} videos indexed from ${units.length} files/title sets`);
    } catch (e) {
      state.error = e.message;
      if (e.code !== 'ENOENT') console.error('[videos] scan failed:', e.message);
    } finally { state.running = false; }
  }
  function perDirCount(perDir, top) {
    let n = 0;
    for (const [d, list] of perDir) if (d === top || d.startsWith(top + path.sep)) n += list.length;
    return n;
  }

  const publicItem = (it) => ({ id: it.id, title: it.title, artist: it.artist || '', song: it.song || '', year: it.year, collection: it.collection,
    kind: it.kind, dur: Math.round(it.dur), w: it.w, h: it.h, mode: it.mode, v: it.v, a: it.a, size: it.size,
    subs: it.subs.map((s) => {
      // "Movie.Name.English.srt" -> "English"; a file named just like the video -> "Subtitles"
      let n = path.basename(s, path.extname(s));
      const stem = stemOf(it.key);
      if (n.toLowerCase().startsWith(stem.toLowerCase())) n = n.slice(stem.length);
      n = n.replace(/[._]/g, ' ').replace(/\s*\[[^\]]*\]/g, '').trim();
      return n.slice(0, 40) || 'Subtitles';
    }),
    thumb: !!it.poster || DECODABLE.has(it.v), path: it.dvd ? path.dirname(it.key) : it.key });

  // ---------------------------------------------------------------- streaming
  async function serveFile(req, res, file, type, send) {
    let st;
    try { st = await fsp.stat(file); } catch { return send(res, 404, 'File missing'); }
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    let start = 0, end = st.size - 1, code = 200;
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600' };
    if (range) {
      if (range[1] === '' && range[2] !== '') start = Math.max(0, st.size - Number(range[2]));
      else { start = Number(range[1] || 0); if (range[2]) end = Math.min(end, Number(range[2])); }
      if (start > end || start >= st.size) return send(res, 416, '', { 'Content-Range': `bytes */${st.size}` });
      code = 206; headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    }
    headers['Content-Length'] = end - start + 1;
    res.writeHead(code, headers);
    if (req.method === 'HEAD') return res.end();
    const rs = fs.createReadStream(file, { start, end });
    rs.pipe(res);
    rs.on('error', () => res.destroy());
    req.on('close', () => rs.destroy());
  }

  function streamConverted(req, res, it, t, send) {
    const kind = it.mode === 'remux' ? 'remux' : 'transcode';
    if (active[kind] >= (kind === 'remux' ? MAX_REMUX : MAX_TRANSCODES)) {
      return send(res, 503, 'Too many videos are playing right now. Try again in a moment.', { 'Retry-After': '10' });
    }
    const input = it.files.length > 1 ? `concat:${it.files.map(abs).join('|')}` : abs(it.files[0]);
    const args = ['-v', 'error', '-nostdin'];
    if (it.dvd) args.push('-fflags', '+genpts');
    if (t > 0) args.push('-ss', String(t));
    args.push('-i', input, '-map', '0:v:0', '-map', `0:a:${it.ai || 0}?`, '-sn', '-dn', '-avoid_negative_ts', 'make_zero');
    const audioOut = (codec, rate) => (it.copyAudio ? ['-c:a', 'copy'] : ['-c:a', codec, '-ac', '2', '-b:a', rate]);
    let type;
    if (kind === 'remux') {
      args.push('-c:v', 'copy');
      if (it.v === 'hevc') args.push('-tag:v', 'hvc1');
      // copied E-AC3 needs its first packets parsed before the header can be written, so no empty_moov then
      args.push(...audioOut('aac', '192k'), '-movflags', it.copyAudio ? 'frag_keyframe+default_base_moof' : 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1');
      type = 'video/mp4';
    } else {
      const vf = [it.interlaced || it.dvd || it.v === 'mpeg2video' ? 'yadif=deint=interlaced' : '', "scale='min(1280,iw)':-2"].filter(Boolean).join(',');
      // VP9 (rather than VP8) so Safari can play it too; realtime settings keep up on this 4-core server
      args.push('-vf', vf, '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-tile-columns', '2', '-threads', '4',
        '-b:v', it.h > 400 ? '2500k' : '1200k', '-g', '120', ...(it.copyAudio ? ['-an'] : ['-c:a', 'libopus', '-b:a', '128k', '-ac', '2']), '-f', 'webm', 'pipe:1');
      type = 'video/webm';
    }
    active[kind]++;
    const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    ff.stderr.on('data', (d) => { if (err.length < 2000) err += String(d).replace(/.*(Unable to create decoder|Last message repeated).*\n?/g, ''); });
    let done = false;
    const finish = () => { if (!done) { done = true; active[kind]--; } };
    ff.on('close', (code) => { finish(); if (code && code !== 255 && !res.writableEnded && err) console.warn(`[videos] ffmpeg ${kind} ${it.key}: ${err.trim().split('\n').pop()}`); });
    ff.on('error', () => { finish(); res.destroy(); });
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    ff.stdout.pipe(res);
    req.on('close', () => ff.kill('SIGKILL'));
  }

  async function thumb(it) {
    const file = path.join(THUMBS, `${it.id}.jpg`);
    try { await fsp.access(file); return file; } catch {}
    if (it.poster) return abs(it.poster);
    if (!DECODABLE.has(it.v)) return null;
    if (thumbJobs.has(it.id)) return thumbJobs.get(it.id);
    const p = thumbSlot().then((release) => new Promise((resolve) => {
      const at = Math.min(Math.max(it.dur * 0.2, 1), 300) / (it.files.length > 1 ? it.files.length : 1);
      const ff = spawn('ffmpeg', ['-v', 'error', '-nostdin', '-ss', String(at.toFixed(1)), '-i', abs(it.files[0]), '-frames:v', '1',
        '-vf', `${it.interlaced || it.dvd ? 'yadif,' : ''}scale=480:-2`, '-q:v', '4', '-y', file], { stdio: 'ignore' });
      const kill = setTimeout(() => ff.kill('SIGKILL'), 30000);
      ff.on('close', (code) => { clearTimeout(kill); resolve(code === 0 ? file : null); });
      ff.on('error', () => resolve(null));
    }).finally(release)).finally(() => thumbJobs.delete(it.id));
    thumbJobs.set(it.id, p);
    return p;
  }

  async function handle(req, res, what, id, sub, { json, send }) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(req, res, { error: 'not found' }, 404);
    if (what === 'videos') {
      return json(req, res, { scannedAt: idx.scannedAt, running: state.running,
        items: Object.values(idx.items).filter((it) => it.mode !== 'none').map(publicItem).sort((a, b) => a.title.localeCompare(b.title)) });
    }
    const it = idx.items[id];
    if (!it) return json(req, res, { error: 'not found' }, 404);
    const url = new URL(req.url, 'http://x');
    if (sub === 'stream') {
      if (it.mode === 'direct') return serveFile(req, res, abs(it.files[0]), it.ext === '.webm' ? 'video/webm' : 'video/mp4', send);
      if (it.mode === 'unsupported') return send(res, 415, 'This video uses a format the browser cannot play and this server cannot convert.');
      if (req.method === 'HEAD') {
        const busy = active[it.mode === 'remux' ? 'remux' : 'transcode'] >= (it.mode === 'remux' ? MAX_REMUX : MAX_TRANSCODES);
        return send(res, busy ? 503 : 200, '', { 'Content-Type': it.mode === 'remux' ? 'video/mp4' : 'video/webm' });
      }
      return streamConverted(req, res, it, Math.max(0, Number(url.searchParams.get('t')) || 0), send);
    }
    if (sub === 'thumb') {
      const f = await thumb(it);
      if (!f) return send(res, 404, '', { 'Cache-Control': 'public, max-age=3600' });
      return send(res, 200, await fsp.readFile(f), { 'Content-Type': /\.png$/i.test(f) ? 'image/png' : 'image/jpeg', 'Cache-Control': 'public, max-age=604800' });
    }
    if (sub === 'subs') {
      const n = Number(url.pathname.split('/').pop());
      const rel = it.subs[n];
      if (!rel) return send(res, 404, 'No such subtitles');
      let text;
      try { text = await fsp.readFile(abs(rel), 'latin1'); } catch { return send(res, 404, 'Subtitles missing'); }
      // most .srt files are UTF-8; fall back to Latin-1 when that fails
      const utf = Buffer.from(text, 'latin1').toString('utf8');
      if (!utf.includes('�')) text = utf;
      return send(res, 200, srtToVtt(text, Number(url.searchParams.get('offset')) || 0), { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'no-store' });
    }
    return json(req, res, publicItem(it));
  }

  return {
    scan, handle,
    status: () => ({ ...state, count: Object.keys(idx.items).length, scannedAt: idx.scannedAt, dir: videoDir,
      modes: Object.values(idx.items).reduce((m, it) => ((m[it.mode] = (m[it.mode] || 0) + 1), m), {}) }),
  };
}
