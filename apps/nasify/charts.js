// "Top 10 on a date": Billboard Hot 100 positions matched to songs in the library.
//   A year: the "Billboard Hot 100 Year End" folders on the NAS (one folder per year, files numbered by rank).
//   A date or month: the weekly Hot 100 chart for that week, from a public archive of every chart since 1958
//   (github.com/mhollingshead/billboard-hot-100). Only the chart date is requested; charts are cached in DATA_DIR/charts.
//   Years without a year-end folder add up that year's weekly charts instead.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const BASE = 'https://raw.githubusercontent.com/mhollingshead/billboard-hot-100/main';
const UA = { 'User-Agent': 'Nasify/1.0 (self-hosted music player)' };
const YEAR_END = /Billboard Hot 100 Year End[^/]*\/((?:19|20)\d\d)\/([^/]+)$/i;

export function createCharts({ dataDir, getTracks, getScannedAt, songKey, artistKey, onlineAllowed }) {
  const dir = path.join(dataDir, 'charts');
  fs.mkdirSync(dir, { recursive: true });
  let index = null, indexAt = -1;
  let dates = null, datesAt = 0;

  // ---------------------------------------------------------------- library index
  function getIndex() {
    if (index && indexAt === getScannedAt()) return index;
    const bySong = new Map(), yearEnd = new Map();
    for (const t of Object.values(getTracks())) {
      if (!t.size || t.err || !t.title) continue;
      const ye = t.path.match(YEAR_END);
      if (ye) {
        const rank = Number((ye[2].match(/^(\d{1,3})\s*[.\-_ ]/) || [])[1]) || t.no || 0;
        if (rank) { const y = +ye[1]; if (!yearEnd.has(y)) yearEnd.set(y, []); yearEnd.get(y).push({ rank, t }); }
      }
      if (/^09\. Karaoke\//.test(t.path) || /karaoke/i.test(t.genre || '')) continue;   // a backing track isn't the hit
      const k = songKey(t.title);
      if (!k) continue;
      if (!bySong.has(k)) bySong.set(k, []);
      bySong.get(k).push(t);
    }
    // the same year-end folder can be on the NAS more than once: one song per rank
    for (const [y, list] of yearEnd) {
      list.sort((a, b) => a.rank - b.rank || a.t.path.localeCompare(b.t.path));
      yearEnd.set(y, list.filter((x, i) => i === 0 || x.rank !== list[i - 1].rank));
    }
    index = { bySong, yearEnd };
    indexAt = getScannedAt();
    return index;
  }
  // "Prince And The Revolution", "Phil Collins Featuring Marilyn Martin", "Earth, Wind & Fire" -> the lead act
  const leadArtist = (a) => artistKey(String(a).split(/\s+(?:featuring|feat\.?|ft\.?|with|duet with|x|&|and|vs\.?)\s+|\s*[,;/]\s*/i)[0]);
  function findInLibrary(song, artist) {
    const list = getIndex().bySong.get(songKey(song));
    if (!list) return null;
    const want = leadArtist(artist), full = artistKey(artist);
    const ok = (t) => {
      const a = artistKey(t.artist || t.albumArtist || '');
      if (!a || !want) return false;
      return a === full || a.includes(want) || (want.length >= 4 && full.includes(a)) || (a.length >= 5 && want.startsWith(a.slice(0, 5)));
    };
    const hits = list.filter(ok);
    if (!hits.length) return null;
    // the original over a remix or live version
    return hits.sort((x, y) => (/remix|live|edit|version|mix\)/i.test(x.title) ? 1 : 0) - (/remix|live|edit|version|mix\)/i.test(y.title) ? 1 : 0))[0];
  }

  // ---------------------------------------------------------------- online charts
  async function cachedJSON(name, url, maxAgeMs) {
    const file = path.join(dir, name);
    try {
      const st = await fsp.stat(file);
      if (!maxAgeMs || Date.now() - st.mtimeMs < maxAgeMs) return JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch {}
    if (!onlineAllowed()) throw Object.assign(new Error('Online chart lookup is turned off (Admin → Library).'), { status: 403 });
    const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`The chart archive answered ${r.status}`);
    const j = await r.json();
    await fsp.writeFile(file, JSON.stringify(j)).catch(() => {});
    return j;
  }
  async function chartDates() {
    if (dates && Date.now() - datesAt < 86400e3) return dates;
    dates = (await cachedJSON('valid_dates.json', `${BASE}/valid_dates.json`, 7 * 86400e3)).slice().sort();
    datesAt = Date.now();
    return dates;
  }
  const weekly = (date) => cachedJSON(`${date}.json`, `${BASE}/date/${date}.json`, 0);

  // The chart in effect on a day: the latest chart dated on or before it (charts are dated by week).
  async function chartFor(day) {
    const ds = await chartDates();
    if (day < ds[0]) throw Object.assign(new Error(`The weekly Billboard Hot 100 starts on ${ds[0]}.`), { status: 404 });
    let pick = ds[0];
    for (const d of ds) { if (d <= day) pick = d; else break; }
    return { date: pick, chart: await weekly(pick), latest: ds[ds.length - 1] };
  }

  // ---------------------------------------------------------------- answer
  function matchList(entries, count) {
    const out = [];
    for (const e of entries) {
      const t = e.id ? null : findInLibrary(e.song, e.artist);
      out.push({ rank: e.rank, song: e.song, artist: e.artist, id: e.id || t?.id || null });
      if (out.filter((x) => x.id).length >= count && out.length >= count) break;
    }
    return out;
  }

  async function forYear(year, count) {
    const ye = getIndex().yearEnd.get(year);
    if (ye?.length) {
      // a folder of that year's year-end chart: every song is on the NAS already
      return { source: 'library', kind: 'year', year, title: `Billboard Year-End Hot 100 of ${year}`,
        entries: ye.slice(0, count).map(({ rank, t }) => ({ rank, song: t.title, artist: t.artist, id: t.id })) };
    }
    // otherwise add up the weekly charts of that year (101 points for #1 ... 1 for #100)
    const ds = (await chartDates()).filter((d) => d.startsWith(`${year}-`));
    if (!ds.length) throw Object.assign(new Error(`There is no Billboard chart for ${year}.`), { status: 404 });
    const points = new Map();
    for (const d of ds) {
      const c = await weekly(d);
      for (const e of c.data || []) {
        const k = `${songKey(e.song)}|${leadArtist(e.artist)}`;
        const p = points.get(k) || { song: e.song, artist: e.artist, score: 0 };
        p.score += 101 - e.this_week;
        points.set(k, p);
      }
    }
    const ranked = [...points.values()].sort((a, b) => b.score - a.score).map((p, i) => ({ rank: i + 1, song: p.song, artist: p.artist }));
    return { source: 'billboard', kind: 'year', year, title: `Billboard Hot 100: biggest hits of ${year}`, weeks: ds.length, entries: matchList(ranked, count) };
  }

  async function forDay(day, count, kind) {
    const { date, chart, latest } = await chartFor(day);
    const entries = (chart.data || []).map((e) => ({ rank: e.this_week, song: e.song, artist: e.artist }));
    return { source: 'billboard', kind, day, chartDate: date, latest, title: `Billboard Hot 100, week of ${date}`, entries: matchList(entries, count) };
  }

  return {
    // q: { year } | { day: 'YYYY-MM-DD' } | { month: 'YYYY-MM' }
    async get(q) {
      const count = Math.max(1, Math.min(100, Number(q.count) || 10));
      if (q.day && /^\d{4}-\d\d-\d\d$/.test(q.day)) return forDay(q.day, count, 'day');
      if (q.month && /^\d{4}-\d\d$/.test(q.month)) return forDay(`${q.month}-15`, count, 'month');   // mid-month chart
      if (q.year && /^\d{4}$/.test(q.year)) return forYear(Number(q.year), count);
      throw Object.assign(new Error('Give a year, a month or a date.'), { status: 400 });
    },
  };
}
