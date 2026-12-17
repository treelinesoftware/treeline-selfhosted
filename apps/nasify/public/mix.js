'use strict';
/* "Make a playlist" — turns a prompt like "songs like Thunderstruck", "Christmas songs",
   "80s rock" or "1 hour of country" into a playlist, using only the library itself:
   artists that share compilations/folders with the seed, year, genre folder and keywords.
   Loaded before app.js; uses its globals (L, U, norm, shuffleArr, ...) at call time. */

const alnum = (s) => norm(s).replace(/[^a-z0-9]/g, '');
// "081. AC DC - Thunderstruck (2003 Remaster)" -> "thunderstruck"
const cleanTitle = (s) => norm(s).replace(/\s*[([{].*?[)\]}]/g, '').replace(/^\d+[\s.\-_)]+(?:.*? - )?/, '').trim();
// Folder names that are not real genres.
const JUNK_GENRES = new Set(['various artist', 'various artists', 'mylist', 'music videos', 'karaoke', '']);

const THEMES = {
  christmas: {
    words: /\b(christmas|xmas|x-mas|navidad|noel|nowell|santa|jingle|sleigh|mistletoe|reindeer|rudolph|frosty|snowman|yule(tide)?|carol(s|ing)?|bethlehem|nativity|manger|feliz|advent|silent night|holy night|little drummer|deck the halls|let it snow|winter wonderland|hark the herald|o come all ye|we three kings|joy to the world|white christmas)\b/,
    weak: /\b(holiday|holidays|merry|snow|winter|chestnuts|bells|angels?|gifts?|presents)\b/,
    genre: /christmas|holiday|xmas/,
    title: 'Christmas Songs',
  },
  halloween: {
    words: /\b(halloween|zombies?|ghostbusters|witch(es|craft)?|spooky|haunted|vampires?|werewolf|thriller|monster mash|graveyard|skeletons?|pumpkin|frankenstein|boogie ?man)\b/,
    weak: /\b(ghosts?|monsters?|devil|dead|night|scream|evil|dark|bad moon)\b/,
    title: 'Halloween Mix',
  },
  love: {
    words: /\b(love|lovers?|loving|in love|valentine|romance|romantic|kiss(es|ing)?|sweetheart|darling|my girl|my baby)\b/,
    weak: /\b(heart|hearts|baby|tonight|forever|together|honey)\b/,
    title: 'Love Songs',
  },
  summer: {
    words: /\b(summer|summertime|beach|surf(in|ing)?|sunshine|island|tropical|vacation|california|hot hot|bikini)\b/,
    weak: /\b(sun|sunny|hot|ocean|sea|waves?|holiday)\b/,
    title: 'Summer Songs',
  },
  party: {
    words: /\b(party|dance|dancing|disco|celebrat(e|ion)|club|boogie|get down|shake it|jump)\b/,
    weak: /\b(night|tonight|groove|move|funky|friday|saturday)\b/,
    title: 'Party Mix',
  },
  sad: {
    words: /\b(cry(ing)?|tears?|lonely|loneliness|alone|goodbye|heartbreak|broken heart|hurt|sorrow|miss you|without you)\b/,
    weak: /\b(rain|blue|sad|gone|lost|over|never)\b/,
    title: 'Sad Songs',
  },
  driving: {
    words: /\b(drive|driving|highway|road|route 66|car|cars|truck|wheels|ride|riding|cruise|cruisin|fast lane|motor)\b/,
    weak: /\b(run|running|go|miles|speed|free|wild|born to)\b/,
    title: 'Road Trip',
  },
};
const THEME_ALIASES = {
  christmas: 'christmas', xmas: 'christmas', 'x-mas': 'christmas', holiday: 'christmas', holidays: 'christmas', festive: 'christmas', carols: 'christmas',
  halloween: 'halloween', spooky: 'halloween', scary: 'halloween',
  love: 'love', romantic: 'love', valentine: 'love', valentines: 'love', romance: 'love',
  summer: 'summer', beach: 'summer',
  party: 'party', dance: 'party', dancing: 'party', disco: 'party',
  sad: 'sad', breakup: 'sad', heartbreak: 'sad', 'break up': 'sad',
  'road trip': 'driving', roadtrip: 'driving', driving: 'driving', drive: 'driving', car: 'driving',
};

// ---------------------------------------------------------------- library index (built once per library load)
// Never used as "similar" songs: sing-alongs, kids, comedy, videos.
const SKIP_GENRES = new Set(['karaoke', 'kids', 'comedy', 'music videos']);
const SKIP_TITLE = /karaoke|in the style of|backing track|ringtone/;
// Alternate recordings: fine if asked for, but not what "songs like X" should be full of.
const VARIANT = /\b(re-?mix|mix|live|demo|edit|version|acoustic|unplugged|rehearsal|take|session|mono|dub|extended|instrumental|reprise|medley|interview|commentary)\b/;
const akeyOf = (t) => (t._a ??= alnum(t.artist));
const songKey = (t) => t._k + '|' + akeyOf(t).slice(0, 2);   // "thunderstruck|ac" (AC, AC/DC, ACDC alike)

let MIX_IDX = null;
function mixIndex() {
  if (MIX_IDX && MIX_IDX.n === L.list.length && MIX_IDX.etag === L.etag) return MIX_IDX;
  const byKey = new Map();          // alnum(artist name) -> Set(artistId)
  const byAkey = new Map();         // alnum(track artist) -> [track]
  const folderArtists = new Map();  // folder -> Set(akey)
  const titleArtists = new Map();   // title key -> Set(akey)   (to spot aliases: AC / AC/DC / ACDC)
  const copies = new Map();         // song key -> number of copies across the library (hits are on many compilations)
  const songYear = new Map();       // song key -> earliest year seen (remasters/compilations carry later years)
  for (const t of L.list) {
    t._ct ??= cleanTitle(t.title); t._k ??= alnum(t._ct); t._v ??= VARIANT.test(norm(t.title)) || /\blive\b|unplugged|bootleg/.test(norm(t.album));
    const g = genreOf(t);
    t._skip ??= SKIP_GENRES.has(g) || SKIP_TITLE.test(norm(t.title + ' ' + t.album));
    const ak = akeyOf(t);
    if (!ak || t._skip) continue;
    let b = byAkey.get(ak); if (!b) byAkey.set(ak, (b = [])); b.push(t);
    const f = t.folder ?? t.albumId;
    let fa = folderArtists.get(f); if (!fa) folderArtists.set(f, (fa = new Set())); fa.add(ak);
    if (t._k.length >= 3) { let ta = titleArtists.get(t._k); if (!ta) titleArtists.set(t._k, (ta = new Set())); ta.add(ak); }
    const sk = songKey(t);
    copies.set(sk, (copies.get(sk) || 0) + 1);
    if (t.year >= 1900 && (!songYear.has(sk) || t.year < songYear.get(sk))) songYear.set(sk, t.year);
  }
  for (const r of L.artists.values()) {
    const k = alnum(r.name); if (!k) continue;
    let s = byKey.get(k); if (!s) byKey.set(k, (s = new Set()));
    s.add(r.id);
  }
  const genres = new Map();         // norm(genre) -> real genre name
  for (const a of L.albums.values()) { const g = norm(a.genre || '').trim(); if (g && !JUNK_GENRES.has(g) && !genres.has(g)) genres.set(g, a.genre.trim()); }
  let maxCopies = 1; for (const c of copies.values()) if (c > maxCopies) maxCopies = c;
  return (MIX_IDX = { n: L.list.length, etag: L.etag, byKey, byAkey, folderArtists, titleArtists, copies, songYear, maxCopies: Math.min(maxCopies, 40), genres });
}
// 0..1: how much of a "hit" a song is, from how many copies of it the library has.
const popularity = (I, t) => Math.min(1, Math.log2(I.copies.get(songKey(t)) || 1) / Math.log2(I.maxCopies));
const yearOfSong = (I, t) => I.songYear.get(songKey(t)) || t.year || 0;
// Artist keys that are the same act spelled differently: they share many song titles.
function aliasesOf(I, ak) {
  const own = new Set((I.byAkey.get(ak) || []).map((t) => t._k).filter((k) => k.length >= 3));
  const shared = new Map();
  for (const k of own) for (const b of I.titleArtists.get(k) || []) if (b !== ak) shared.set(b, (shared.get(b) || 0) + 1);
  const out = new Set([ak]);
  for (const [b, n] of shared) {
    const theirs = new Set((I.byAkey.get(b) || []).map((t) => t._k)).size;
    if (n >= 3 && n >= 0.3 * Math.min(own.size, theirs) && (b.startsWith(ak.slice(0, 2)) || ak.startsWith(b.slice(0, 2)))) out.add(b);
  }
  return out;
}
const genreOf = (t) => norm(L.albums.get(t.albumId)?.genre || '').trim();

function lev(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]; let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

// ---------------------------------------------------------------- prompt parsing
function parsePrompt(text) {
  let s = ' ' + norm(text).replace(/[“”"]/g, ' ').replace(/\s+/g, ' ') + ' ';
  const p = { count: 50, minutes: 0, from: 0, to: 0, like: '', by: '', theme: '', rest: '' };
  s = s.replace(/\b(\d{1,3})\s*(songs?|tracks?|tunes?)\b/, (_, n) => { p.count = Math.min(300, Math.max(5, +n)); return ' '; });
  s = s.replace(/\b(\d+(?:\.\d+)?|an?|one|two|three)\s*(hours?|hrs?)\b/, (_, n) => { p.minutes = 60 * ({ a: 1, an: 1, one: 1, two: 2, three: 3 }[n] || +n); return ' '; });
  s = s.replace(/\b(\d{2,3})\s*(minutes?|mins?)\b/, (_, n) => { p.minutes = +n; return ' '; });
  // years: "1985-1990", "from 1985", "80s", "1980s", "2000s", "nineties"
  const words = { fifties: 50, sixties: 60, seventies: 70, eighties: 80, nineties: 90 };
  s = s.replace(/\b((?:19|20)\d\d)\s*(?:-|to|–)\s*((?:19|20)\d\d)\b/, (_, a, b) => { p.from = +a; p.to = +b; return ' '; });
  s = s.replace(/\b(?:from |in )?(?:the )?((?:19|20)?\d0)'?s\b/, (_, d) => {
    let y = +d; if (y < 100) y += y >= 30 ? 1900 : 2000; p.from = y; p.to = y + 9; return ' ';
  });
  s = s.replace(/\b(?:from |in )?(?:the )?(fifties|sixties|seventies|eighties|nineties)\b/, (_, w) => { p.from = 1900 + words[w]; p.to = p.from + 9; return ' '; });
  s = s.replace(/\b(?:from|in|released in) ((?:19|20)\d\d)\b/, (_, y) => { p.from = p.to = +y; return ' '; });
  s = s.replace(/\b(?:old|classic) ?(?:songs|music|hits)?\b/, (m) => { if (!p.to) p.to = 1989; return ' '; });
  s = s.replace(/\b(i'd like|i would like|id like|i like)\b/g, ' ');
  // "like X" / "by X" first, so filler words inside a title ("the", "of") survive
  const like = s.match(/\b(?:like|similar to|sounds? like|that sound like|in the style of|reminds? me of|such as|inspired by|vibe of|vibes like)\s+(.+)$/);
  if (like) { p.like = like[1].replace(/\b(please|songs?|music|tracks?)\s*$/g, '').trim(); s = s.slice(0, like.index); }
  const by = s.match(/\b(?:songs |music |tracks )?by\s+(.+)$/);
  if (by && !p.like) { p.by = by[1].replace(/\s*please\s*$/, '').trim(); s = s.slice(0, by.index); }
  // filler
  s = s.replace(/\b(please|can you|could you|i want|i'd like|i would like|give me|make me|make|create|build|play|put together|generate|find me|find)\b/g, ' ')
       .replace(/\b(an?|some|the|of|with|my|me|for|list|playlist|mix|mixtape|songs?|music|tracks?|tunes|hits|best|good|great|favou?rite|top)\b/g, ' ');
  if (p.like) { const m = p.like.match(/^(.+?)\s+by\s+(.+)$/); if (m) { p.like = m[1].trim(); p.likeBy = m[2].trim(); } }
  s = s.replace(/\s+/g, ' ').trim();
  for (const [alias, theme] of Object.entries(THEME_ALIASES)) {
    const re = new RegExp(`\\b${alias.replace(/[-]/g, '\\-')}\\b`);
    if (re.test(s)) { p.theme = theme; s = s.replace(re, ' ').replace(/\s+/g, ' ').trim(); break; }
  }
  p.rest = s.replace(/\b(from|in|and|or|to|by|on)\b/g, ' ').replace(/\s+/g, ' ').trim();
  return p;
}

// Find what "Thunderstuck" refers to: a song (fuzzy), an artist, or an album.
function resolveSeed(q, byText) {
  const I = mixIndex();
  const k = alnum(q);
  if (!k) return null;
  let artistFilter = null;
  if (byText) { const a = findArtists(byText); if (a.size) artistFilter = a; }
  const okArtist = (t) => !artistFilter || artistFilter.has(t.artistId);
  const artists = artistFilter ? null : findArtists(q, true);
  let tracks = L.list.filter((t) => t._k === k && okArtist(t));
  // An exact artist name beats a song title ("songs like Queen")
  // An artist name beats a song title ("songs like Queen") unless the song is the bigger thing
  // ("The Final Countdown" is also a stray artist tag somewhere).
  const artistTracks = artists?.size ? [...artists].reduce((n, id) => n + (L.artists.get(id)?.tracks || 0), 0) : 0;
  if (artists?.size && (!tracks.length || artistTracks > tracks.length * 2)) {
    return { kind: 'artist', artists, name: L.artists.get([...artists][0]).name };
  }
  if (!tracks.length && k.length >= 4) tracks = L.list.filter((t) => t._k.startsWith(k) && okArtist(t));
  if (!tracks.length && k.length >= 5) {
    const max = k.length >= 10 ? 2 : 1;
    let best = max + 1;
    for (const t of L.list) {
      if (!okArtist(t) || Math.abs(t._k.length - k.length) > max) continue;
      const d = lev(k, t._k, max);
      if (d > max) continue;
      if (d < best) { best = d; tracks = [t]; } else if (d === best) tracks.push(t);
    }
  }
  if (tracks.length) {
    // The most common artist among the matches is usually the right one.
    const cnt = new Map();
    for (const t of tracks) if (t.artistId) cnt.set(t.artistId, (cnt.get(t.artistId) || 0) + (t.year ? 1.1 : 1));
    const top = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const t = tracks.find((x) => x.artistId === top) || tracks[0];
    const merged = new Set([t.artistId].filter(Boolean));
    const ak = alnum(t.artist);
    for (const id of I.byKey.get(ak) || []) merged.add(id);
    return { kind: 'track', track: t, artists: merged, name: t.title };
  }
  const fuzzyArtists = findArtists(q, false, true);
  if (fuzzyArtists.size) return { kind: 'artist', artists: fuzzyArtists, name: L.artists.get([...fuzzyArtists][0]).name };
  const al = L.albumList.find((a) => alnum(a.name) === k) || (k.length >= 4 && L.albumList.find((a) => alnum(a.name).startsWith(k)));
  if (al) return { kind: 'album', album: al, artists: new Set([al.artistId]), name: al.name };
  return null;
}
function findArtists(q, exactOnly = false, fuzzy = false) {
  const I = mixIndex();
  const k = alnum(q); const out = new Set();
  if (!k) return out;
  for (const id of I.byKey.get(k) || []) out.add(id);
  if (out.size || exactOnly) return out;
  for (const [key, ids] of I.byKey) if (key.length > 3 && (key.startsWith(k) || (k.length > 4 && key.includes(k)))) for (const id of ids) out.add(id);
  if (out.size || !fuzzy || k.length < 5) return out;
  for (const [key, ids] of I.byKey) if (lev(k, key, k.length >= 10 ? 2 : 1) <= (k.length >= 10 ? 2 : 1)) for (const id of ids) out.add(id);
  return out;
}

// ---------------------------------------------------------------- building
const inYears = (p) => (t) => !p.from || (t.year && t.year >= p.from && t.year <= (p.to || p.from));
const dedupeKey = (t) => ((t._k ??= alnum(cleanTitle(t.title))) || t.id) + '|' + alnum(t.artist).slice(0, 2);

// Pick from scored candidates: highest score first (with some randomness), at most `perArtist`
// songs per artist, no duplicate recordings of the same song, until count/minutes are reached.
function pickTracks(scored, p, { perArtist = 3, first = null } = {}) {
  const seen = new Set(), perA = new Map(), out = [];
  let secs = 0;
  const want = p.minutes ? Infinity : p.count;
  const take = (t) => {
    const k = dedupeKey(t);
    if (seen.has(k)) return false;
    const a = alnum(t.artist) || t.artistId;
    if ((perA.get(a) || 0) >= perArtist) return false;
    seen.add(k); perA.set(a, (perA.get(a) || 0) + 1);
    out.push(t.id); secs += t.duration || 210;
    return true;
  };
  if (first) take(first);
  for (const [t] of scored.sort((a, b) => b[1] - a[1])) {
    if (out.length >= want || (p.minutes && secs >= p.minutes * 60)) break;
    take(t);
  }
  return out;
}

function similarMix(seed, p) {
  const I = mixIndex();
  // The seed act, including other spellings of its name.
  const seedKeys = new Set();
  for (const id of seed.artists) { const n = L.artists.get(id)?.name; if (n) for (const k of aliasesOf(I, alnum(n))) seedKeys.add(k); }
  if (seed.track) for (const k of aliasesOf(I, akeyOf(seed.track))) seedKeys.add(k);
  const seedTracks = [...seedKeys].flatMap((k) => I.byAkey.get(k) || []);
  const years = seedTracks.map((t) => yearOfSong(I, t)).filter(Boolean).sort((a, b) => a - b);
  const year = (seed.track && yearOfSong(I, seed.track)) || years[Math.floor(years.length / 2)] || 0;
  const gcount = new Map();
  for (const t of seedTracks) { const g = genreOf(t); if (!JUNK_GENRES.has(g)) gcount.set(g, (gcount.get(g) || 0) + 1); }
  const genre = [...gcount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  const wantVariants = seed.track?._v;

  // Similar acts: ones that share folders (compilations, curated lists, soundtracks) with the seed.
  // Small, focused folders ("80s Rock Essentials") count for much more than huge ones ("Billboard 1920-2018").
  const seedFolders = new Set(seedTracks.map((t) => t.folder ?? t.albumId));
  const score = new Map(), reach = new Map();
  for (const f of seedFolders) {
    const acts = I.folderArtists.get(f);
    if (!acts || acts.size < 2) continue;
    const w = 1 / Math.log2(acts.size + 1) ** 1.5;
    for (const b of acts) if (!seedKeys.has(b)) score.set(b, (score.get(b) || 0) + w);
  }
  // Your own playlists count too: songs you put next to this artist.
  for (const pl of U.playlists || []) {
    const ts = pl.tracks.map((id) => L.tracks.get(id)).filter(Boolean);
    if (!ts.some((t) => seedKeys.has(akeyOf(t)))) continue;
    for (const t of ts) { const b = akeyOf(t); if (b && !seedKeys.has(b)) score.set(b, (score.get(b) || 0) + 0.5); }
  }
  // Damp acts that are on every compilation (otherwise every list fills with the Beatles).
  for (const [b, s] of score) {
    let n = reach.get(b);
    if (n === undefined) { n = new Set((I.byAkey.get(b) || []).map((t) => t.folder ?? t.albumId)).size; reach.set(b, n); }
    score.set(b, s / Math.max(1, n) ** 0.35);
  }
  const ranked = [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, 60);
  const maxS = ranked[0]?.[1] || 1;
  const yearOk = inYears(p);
  const yearBonus = (t) => { const y = yearOfSong(I, t); return !year || !y ? 0 : Math.max(0, 1 - Math.abs(y - year) / 10); };
  const trackScore = (t) => popularity(I, t) * 1.4 + yearBonus(t) * 0.8 + (genre && genreOf(t) === genre ? 0.2 : 0)
    - (t._v && !wantVariants ? 1.2 : 0) + Math.random() * 0.8;
  const seedSong = seed.track && songKey(seed.track);
  const scored = [];
  for (const [b, s] of ranked) {
    for (const t of I.byAkey.get(b) || []) {
      if (!yearOk(t) || songKey(t) === seedSong) continue;
      scored.push([t, (s / maxS) * 2 + trackScore(t)]);
    }
  }
  const want = p.minutes ? Math.ceil(p.minutes / 3.8) : p.count;
  // Not enough neighbours (the act only appears on its own albums): fill from the same genre and era.
  if (scored.length < want * 3) {
    for (const t of L.list) {
      if (t._skip || seedKeys.has(akeyOf(t)) || !yearOk(t)) continue;
      const g = genre && genreOf(t) === genre;
      if (!g && !(year && yearOfSong(I, t) && Math.abs(yearOfSong(I, t) - year) <= 5)) continue;
      if (Math.random() > 0.2) continue; // sample; the library is big
      scored.push([t, (g ? 0.3 : 0) + trackScore(t)]);
    }
  }
  // A handful from the seed act itself, favouring its best-known songs.
  const own = seedTracks.filter((t) => yearOk(t) && songKey(t) !== seedSong)
    .map((t) => [t, popularity(I, t) * 2 - (t._v && !wantVariants ? 1.5 : 0) + Math.random()]);
  const ownIds = pickTracks(own, { ...p, minutes: 0, count: Math.max(2, Math.round(want * 0.15)) }, { perArtist: 99 });
  const restIds = pickTracks(scored, { ...p, count: want - ownIds.length - (seed.track ? 1 : 0), minutes: p.minutes ? p.minutes - ownIds.length * 3.8 : 0 }, { perArtist: 2 });
  // Spread the seed act's songs through the list instead of bunching them.
  const out = seed.track ? [seed.track.id] : [];
  const step = Math.max(2, Math.floor(restIds.length / (ownIds.length + 1)));
  restIds.forEach((id, i) => { out.push(id); if ((i + 1) % step === 0 && ownIds.length) out.push(ownIds.shift()); });
  out.push(...ownIds);
  // Show the most common spelling of the act's name.
  const names = new Map(); for (const t of seedTracks) names.set(t.artist, (names.get(t.artist) || 0) + 1);
  const longest = Math.max(0, ...[...names.keys()].filter((n) => names.get(n) >= 3).map((n) => alnum(n).length));
  const artistName = [...names.entries()].filter(([n]) => alnum(n).length === longest).sort((a, b) => b[1] - a[1])[0]?.[0] || seed.track?.artist || seed.name;
  const era = year ? `, leaning towards the ${Math.floor(year / 10) * 10}s` : '';
  return {
    name: `Songs like ${seed.kind === 'track' ? seed.track._ct.replace(/\b\w/g, (c) => c.toUpperCase()) : seed.name}`,
    note: seed.kind === 'track'
      ? `Starts with ${seed.track.title} by ${artistName}, then well-known songs by acts that share compilations and lists with them on your NAS${era}.`
      : `Based on ${seed.name}: well-known songs by acts that share compilations and lists with them on your NAS${era}.`,
    ids: dedupeIds(out),
  };
}
const dedupeIds = (ids) => [...new Set(ids)];

function themeMix(themeKey, p) {
  const th = THEMES[themeKey];
  const yearOk = inYears(p);
  const restTerms = `${p.rest} ${p.by}`.trim().split(' ').filter((w) => w.length > 2);
  const scored = [];
  // Albums with a theme word in their name ("A Very Merry Christmas") count for every track on them.
  const albumHit = new Map();
  for (const a of L.albums.values()) {
    const n = norm(a.name);
    const g = norm(a.genre || '');
    let s = 0;
    if (th.genre && th.genre.test(g)) s += 3;
    if (th.words.test(n)) s += 3; else if (th.weak.test(n)) s += 0.7;
    if (s) albumHit.set(a.id, s);
  }
  const I = mixIndex();
  for (const t of L.list) {
    if (!yearOk(t) || t._skip) continue;
    const title = t._ct;
    let s = albumHit.get(t.albumId) || 0;
    if (th.words.test(title)) s += 3; else if (th.weak.test(title)) s += 1;
    if (s < 2) continue;
    if (restTerms.length) { // "christmas rock", "country christmas"
      const hay = norm(`${t.artist} ${genreOf(t)} ${t.album}`);
      if (restTerms.some((w) => hay.includes(w))) s += 2;
    }
    scored.push([t, s + popularity(I, t) * 2 - (t._v ? 1 : 0) + Math.random() * 2]);
  }
  return {
    name: (p.rest ? cap(p.rest) + ' ' : '') + th.title + yearLabel(p),
    note: `Songs whose title, album or genre matches the theme${restTerms.length ? `, favouring "${p.rest}"` : ''}. ${scored.length.toLocaleString()} matching songs on your NAS.`,
    ids: pickTracks(scored, p, { perArtist: 4 }),
  };
}

// Anything else: a genre folder, an artist, words in titles/albums, and/or a decade.
function keywordMix(p, raw) {
  const I = mixIndex();
  const yearOk = inYears(p);
  const q = p.by || p.rest;
  const scored = [];
  let label = '', note = '', exact = false;
  if (q) {
    const nq = norm(q).trim();
    const genre = [...I.genres.keys()].find((g) => g === nq || g === nq + 's' || g + 's' === nq || g.replace(/[^a-z0-9]/g, '') === alnum(nq));
    const artists = p.by ? findArtists(p.by, false, true) : findArtists(q, true);
    if (genre && !p.by) {
      for (const t of L.list) if (genreOf(t) === genre && yearOk(t)) scored.push([t, Math.random()]);
      label = I.genres.get(genre); note = `Random ${I.genres.get(genre)} songs`; exact = true;
    } else if (artists.size) {
      const keys = new Set();
      for (const id of artists) { const n = L.artists.get(id)?.name; if (n) for (const k of aliasesOf(I, alnum(n))) keys.add(k); }
      for (const k of keys) for (const t of I.byAkey.get(k) || []) if (yearOk(t)) scored.push([t, popularity(I, t) * 2 - (t._v ? 1 : 0) + Math.random() + (U.plays?.[t.id] ? 0.5 : 0)]);
      label = L.artists.get([...artists][0]).name; note = `Songs by ${label}`; exact = true;
      if (!p.from) return { name: `This is ${label}`, note: note + '.', ids: pickTracks(scored, p, { perArtist: 999 }) };
    } else {
      const terms = nq.split(' ').filter((w) => w.length > 1);
      for (const t of L.list) {
        if (!yearOk(t) || t._skip) continue;
        const title = norm(t.title), meta = norm(`${t.album} ${t.artist} ${L.albums.get(t.albumId)?.genre || ''}`);
        let s = 0;
        for (const w of terms) { const re = new RegExp(`\\b${w.replace(/[^a-z0-9]/g, '')}`); if (re.test(title)) s += 2; else if (re.test(meta)) s += 1; }
        if (s >= terms.length) scored.push([t, s + Math.random() * 2]);
      }
      label = cap(q); note = `Songs with "${q}" in the title, album, artist or genre`;
    }
  } else if (p.from) {
    for (const t of L.list) if (yearOk(t)) scored.push([t, Math.random()]);
    note = 'Random songs';
  }
  if (!scored.length) return null;
  return { exact: !!exact, name: (label || 'Mix') + yearLabel(p), note: `${note}${p.from ? ` from ${yearText(p)}` : ''}.`, ids: pickTracks(scored, p, { perArtist: 3 }) };
}
const cap = (s) => s.replace(/\b\w/g, (c) => c.toUpperCase());
const yearText = (p) => (p.from === p.to ? `${p.from}` : p.to - p.from === 9 && p.from % 10 === 0 ? `the ${p.from % 100 === 0 ? p.from : String(p.from).slice(2)}s` : `${p.from || '…'}–${p.to}`);
const yearLabel = (p) => (p.from ? ` (${yearText(p)})` : '');

function makeMix(text) {
  if (!L.list.length) return { error: 'Your library is still loading.' };
  mixIndex();
  const p = parsePrompt(text);
  if (p.like) {
    const seed = resolveSeed(p.like, p.likeBy);
    if (!seed) return { error: `I couldn't find "${p.like}" in your library. Check the spelling, or try an artist name.` };
    return finish(similarMix(seed, p));
  }
  if (p.theme) return finish(themeMix(p.theme, p));
  const kw = keywordMix(p, text);
  // "thunderstruck" on its own: a song name with few word matches means "songs like ..."
  if (!kw || (kw.ids.length < 15 && !kw.exact)) {
    const seed = p.rest && resolveSeed(p.rest);
    if (seed) return finish(similarMix(seed, p));
  }
  if (kw) return finish(kw);
  return { error: `Nothing in your library matched "${text}". Try "songs like <a song or artist>", a genre, a decade or a theme like Christmas.` };
}
function finish(r) {
  // Same songs, but the copies the user's Audio quality setting prefers.
  r.ids = [...new Set(r.ids.map((id) => bestCopy(L.tracks.get(id)).id))];
  if (!r.ids.length) return { error: 'No songs matched that. Try something broader.' };
  return r;
}

// ---------------------------------------------------------------- "top 10 on a date" (Billboard charts)
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const monthNo = (w) => { const i = MONTHS.findIndex((m) => m.startsWith(w.toLowerCase().replace('.', '')) && w.length >= 3); return i < 0 ? 0 : i + 1; };
const pad2 = (n) => String(n).padStart(2, '0');
const validDay = (y, m, d) => { const dt = new Date(Date.UTC(y, m - 1, d)); return dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d; };
const CHART_WORDS = /\b(top\s*\d+|top (?:songs|hits|tracks|ten|twenty|forty)|charts?|billboard|hot\s*100|number\s*ones?|no\.?\s*1s?|biggest (?:hits|songs)|hit parade)\b|#\s*1\b/i;
// -> { q: {day|month|year}, count, label } or null
function parseChartPrompt(text) {
  const t = text.trim();
  const chartish = CHART_WORDS.test(t);
  const cnt = t.match(/\btop\s*(\d{1,3})\b/i) || t.match(/\b(\d{1,3})\s*(?:songs|hits|tracks)\b/i);
  const words = { ten: 10, twenty: 20, forty: 40 };
  const wc = t.match(/\btop (ten|twenty|forty)\b/i);
  const count = Math.max(1, Math.min(100, cnt ? +cnt[1] : wc ? words[wc[1].toLowerCase()] : 10));
  const MON = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
  let y, m, d, mm;
  if ((mm = t.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/))) [y, m, d] = [+mm[1], +mm[2], +mm[3]];
  else if ((mm = t.match(new RegExp(`\\b${MON}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'i')))) [y, m, d] = [+mm[3], monthNo(mm[1]), +mm[2]];
  else if ((mm = t.replace(/\btop\s*\d{1,3}\b/gi, 'top').match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MON},?\\s+(\\d{4})\\b`, 'i')))) [y, m, d] = [+mm[3], monthNo(mm[2]), +mm[1]];
  else if ((mm = t.match(/\b(\d{1,2})[/.](\d{1,2})[/.](\d{4})\b/))) {
    const a = +mm[1], b = +mm[2];
    [y, m, d] = a > 12 ? [+mm[3], b, a] : [+mm[3], a, b];   // m/d/yyyy unless the first number can't be a month
  } else if (/\b(today|this week)\b/i.test(t) && chartish) {
    const n = new Date(); [y, m, d] = [n.getFullYear(), n.getMonth() + 1, n.getDate()];
  }
  if (y && m && d) {
    if (!validDay(y, m, d)) return null;
    const day = `${y}-${pad2(m)}-${pad2(d)}`;
    return { q: { day }, count, label: new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }) };
  }
  if (!chartish) return null;   // "songs from 1985" without chart words is a normal mix of the library
  if ((mm = t.match(new RegExp(`\\b${MON},?\\s+(\\d{4})\\b`, 'i')))) {
    const mo = monthNo(mm[1]);
    return { q: { month: `${mm[2]}-${pad2(mo)}` }, count, label: `${cap(MONTHS[mo - 1])} ${mm[2]}` };
  }
  if ((mm = t.match(/\b((?:19|20)\d\d)\b/))) return { q: { year: mm[1] }, count, label: mm[1] };
  return null;
}
async function chartMix(cp) {
  const qs = new URLSearchParams({ ...cp.q, count: cp.count });
  const r = await fetch(`api/charts?${qs}`, { headers: U.name ? { 'X-Nasify-User': U.name } : {} });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return { error: j.error || `The chart lookup failed (${r.status}).` };
  const ids = [];
  for (const e of j.entries) {
    const t = e.id && L.tracks.get(e.id);
    if (t && !ids.includes(bestCopy(t).id)) ids.push(bestCopy(t).id);
  }
  const missing = j.entries.filter((e) => !e.id || !L.tracks.get(e.id));
  const last = j.entries[j.entries.length - 1]?.rank;
  const when = cp.label;
  const name = `Billboard Top ${cp.count} — ${when}`;
  let note = j.source === 'library' ? `From the Billboard Year-End Hot 100 of ${j.year} on your NAS.`
    : j.kind === 'year' ? `The biggest hits of ${j.year}, added up from ${j.weeks} weekly Billboard Hot 100 charts.`
    : `The Billboard Hot 100 for the week of ${fmtDay(j.chartDate)}${j.kind === 'month' ? ' (mid-month)' : ''}.`;
  if (j.latest && j.day > j.latest) note += ` That's the newest chart in the archive.`;
  if (missing.length) {
    const shown = missing.slice(0, 6).map((e) => `#${e.rank} ${e.song} by ${e.artist}`).join('; ');
    note += ` Not on your NAS: ${shown}${missing.length > 6 ? ` and ${missing.length - 6} more` : ''}`;
    note += ids.length >= cp.count ? `, so this goes down to #${last}.` : '.';
  }
  if (!ids.length) return { error: `None of the top ${j.entries.length} songs on the Billboard chart for ${when} are on your NAS.` };
  return { name, note, ids, chart: true };
}
const fmtDay = (iso) => new Date(iso + 'T00:00:00Z').toLocaleDateString(undefined, { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });

// ---------------------------------------------------------------- page: #/make?q=...
let MIX = null;  // { q, name, note, ids }
function mixExamples() {
  const ex = ['Christmas songs', '80s rock', 'Songs like Thunderstruck', '1 hour of country', 'Love songs from the 90s', 'Halloween party'];
  const fav = Object.entries(U.plays || {}).sort((a, b) => b[1] - a[1]).map(([id]) => L.tracks.get(id)).find(Boolean);
  if (fav) ex.splice(2, 1, `Songs like ${fav.title}`);
  return ex;
}
function renderMake(el) {
  const q = route.q.get('q') || '';
  const cp = q ? parseChartPrompt(q) : null;
  if (q && (!MIX || MIX.q !== q || (MIX.error && !cp))) {
    if (cp) {
      MIX = { q, loading: true, ids: [] };
      chartMix(cp).catch((e) => ({ error: e.message || 'The chart lookup failed.' })).then((r) => {
        if (MIX?.q !== q) return;
        MIX = r.error ? { q, error: r.error, ids: [] } : { q, ...r };
        if (route.name === 'make' && route.q.get('q') === q) render();
      });
    } else {
      const r = makeMix(q);
      MIX = r.error ? { q, error: r.error, ids: [] } : { q, ...r };
    }
  }
  const has = q && MIX && !MIX.error && !MIX.loading;
  const dur = has ? MIX.ids.reduce((s, id) => s + (L.tracks.get(id)?.duration || 0), 0) : 0;
  el.innerHTML = `<div class="page make">
    <h1 class="greeting">Make a playlist</h1>
    <form class="make-form" id="make-form">
      <svg viewBox="0 0 24 24"><path d="M12 2l1.8 5.2L19 9l-5.2 1.8L12 16l-1.8-5.2L5 9l5.2-1.8zm6 11 .9 2.6 2.6.9-2.6.9L18 20l-.9-2.6-2.6-.9 2.6-.9zM5 14l.7 1.8 1.8.7-1.8.7L5 19l-.7-1.8-1.8-.7 1.8-.7z"/></svg>
      <input id="make-input" type="text" autocomplete="off" placeholder='Describe it: "songs like Thunderstruck", "Christmas songs", "90s country"…' value="${esc(q)}">
      <button class="pill-btn" type="submit">Make it</button>
    </form>
    <div class="chips">${mixExamples().map((e) => `<a class="chip" href="#/make?q=${encodeURIComponent(e)}">${esc(e)}</a>`).join('')}</div>
    <form class="chart-form" id="chart-form">
      <span class="lbl">Top songs on a date</span>
      <select id="chart-count" aria-label="How many songs">${[10, 20, 40, 100].map((n) => `<option value="${n}" ${cp && cp.count === n ? 'selected' : ''}>Top ${n}</option>`).join('')}</select>
      <input type="date" id="chart-day" min="1958-08-04" max="${new Date().toISOString().slice(0, 10)}" value="${cp?.q.day || ''}" aria-label="Date">
      <span class="hint">or a year:</span>
      <input type="number" id="chart-year" min="1920" max="${new Date().getFullYear()}" placeholder="1985" value="${cp?.q.year || ''}" aria-label="Year">
      <button class="pill-btn" type="submit">Make it</button>
    </form>
    ${!q ? `<div class="hint make-hint">Works from what's on your NAS: song and artist names (spelling doesn't have to be perfect), genres, years and decades,
      and themes like Christmas, Halloween, love, summer, party, sad or road trip. Add "20 songs" or "2 hours" to set the length.
      For the Billboard chart of a day, ask for "top 10 on July 4 1985", "top 20 of March 1990" or "top 10 of 1977", or pick a date above.</div>` : ''}
    ${q && MIX.loading ? `<div class="empty"><h2>Looking up the chart…</h2></div>` : ''}
    ${q && MIX.error ? `<div class="empty"><h2>No playlist yet</h2><p>${esc(MIX.error)}</p></div>` : ''}
    ${has ? `<div class="mix-result">
      <div class="mix-head">
        <input class="mix-name" id="mix-name" value="${esc(MIX.name)}" maxlength="100" aria-label="Playlist name">
        <div class="hint">${esc(MIX.note)}</div>
        <div class="hint">${MIX.ids.length} songs${dur ? `, ${fmtLong(dur)}` : ''}</div>
      </div>
      <div class="action-bar">
        <button class="big-play" id="mix-play" title="Play">${ICON.play}</button>
        <button class="pill-btn" id="mix-save">Save as playlist</button>
        <button class="pill-btn ghost" id="mix-again" title="Make a different one from the same prompt">Try again</button>
      </div>
      <div id="mix-tracks">${trackTable(MIX.ids, { ctx: { type: 'mix', id: 'mix' } })}</div>
    </div>` : ''}
  </div>`;
  const input = $('#make-input', el);
  if (!q) setTimeout(() => input.focus(), 0);
  $('#make-form', el).onsubmit = (e) => {
    e.preventDefault();
    const v = input.value.trim(); if (!v) return;
    if (v === q) MIX = null;
    go(`#/make?q=${encodeURIComponent(v)}`);
  };
  $('#chart-day', el).oninput = () => { $('#chart-year', el).value = ''; };
  $('#chart-year', el).oninput = () => { $('#chart-day', el).value = ''; };
  $('#chart-form', el).onsubmit = (e) => {
    e.preventDefault();
    const n = $('#chart-count', el).value, day = $('#chart-day', el).value, yr = $('#chart-year', el).value.trim();
    if (!day && !/^\d{4}$/.test(yr)) { toast('Pick a date or type a year'); return; }
    const v = day ? `Top ${n} on ${day}` : `Top ${n} of ${yr}`;
    if (v === q) MIX = null;
    go(`#/make?q=${encodeURIComponent(v)}`);
  };
  if (!has) return;
  const ctx = { type: 'mix', id: 'mix' };
  wireTracks($('#mix-tracks', el), () => MIX.ids, ctx);
  $('#mix-play', el).onclick = () => (isCtx('mix', 'mix') && cur() ? togglePlay() : playList(MIX.ids, 0, ctx));
  $('#mix-name', el).onchange = (e) => { MIX.name = e.target.value.trim() || MIX.name; };
  $('#mix-again', el).onclick = () => { MIX = null; render(); };
  $('#mix-save', el).onclick = async (e) => {
    e.target.disabled = true;
    try {
      const pl = await createPlaylist(MIX.ids, ($('#mix-name', el).value.trim() || MIX.name).slice(0, 100));
      toast(`Saved "${pl.name}"`);
      go(`#/playlist/${pl.id}`);
    } catch (err) { e.target.disabled = false; toast(err.message || 'Could not save'); }
  };
}
function removeFromMix(id) { if (MIX) { MIX.ids = MIX.ids.filter((x) => x !== id); render(); } }
