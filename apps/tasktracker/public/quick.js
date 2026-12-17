'use strict';
// Reads a task typed on one line, such as "Fix login page friday 2h #website @lee !high".
// #project, @person and !priority count anywhere. Dates, times and repeats count only at the end,
// so "Write the Friday report" keeps its name.
// options: projects [{id,name}], members(project) -> [{id,name}], me, project (the one chosen now), today (YYYY-MM-DD), dayFirst
function parseQuick(text, { projects = [], members = () => [], me = null, project = null, today, dayFirst = false }) {
  const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const REPEATS = { daily: 'daily', 'every day': 'daily', 'every weekday': 'weekdays', weekly: 'weekly', 'every week': 'weekly', biweekly: 'biweekly', 'every 2 weeks': 'biweekly', 'every other week': 'biweekly',
    monthly: 'monthly', 'every month': 'monthly', quarterly: 'quarterly', 'every 3 months': 'quarterly', yearly: 'yearly', 'every year': 'yearly' };
  const now = new Date(`${today}T00:00Z`), plus = (n) => new Date(now.getTime() + n * 864e5).toISOString().slice(0, 10);
  const squash = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  // The closest name: exact, then one that starts with it, then one that contains it.
  const closest = (list, typed) => {
    const want = squash(typed);
    return want ? [(n) => n === want, (n) => n.startsWith(want), (n) => n.includes(want)].reduce((found, test) => found || list.find((x) => test(squash(x.name))), undefined) : undefined;
  };
  const named = (list, s, min) => list.findIndex((x) => x === s || (s.length >= min && s.length <= 4 && x.startsWith(s)));
  const date = (y, m, d) => { const x = new Date(Date.UTC(y, m, d)); return x.getUTCMonth() === m && x.getUTCDate() === d ? x.toISOString().slice(0, 10) : null; };
  // Without a year, a date that has passed means next year.
  const coming = (m, d, y) => { const x = date(y || now.getUTCFullYear(), m, d); return x && !y && x < today ? date(now.getUTCFullYear() + 1, m, d) : x; };
  const weekday = (s) => { const n = named(DAYS, s, 3); return n < 0 ? null : (n - now.getUTCDay() + 7) % 7 || 7; };
  const readDate = (s) => {
    let m;
    if (s === 'today') return today;
    if (['tomorrow', 'tmr', 'tmrw'].includes(s)) return plus(1);
    const monday = (8 - now.getUTCDay()) % 7 || 7; // days until next Monday
    if (s === 'next week') return plus(monday);
    if ((m = /^next (\w+)$/.exec(s))) { const n = named(DAYS, m[1], 3); return n < 0 ? null : plus(monday + (n + 6) % 7); }
    if ((m = /^in (\d{1,3}) (day|week)s?$/.exec(s))) return plus(Number(m[1]) * (m[2] === 'week' ? 7 : 1));
    if (weekday(s)) return plus(weekday(s));
    if ((m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(s))) return date(Number(m[1]), m[2] - 1, Number(m[3]));
    if ((m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/.exec(s))) { const [a, b] = dayFirst ? [m[2], m[1]] : [m[1], m[2]]; return coming(a - 1, Number(b), Number(m[3])); }
    if ((m = /^([a-z]+) (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/.exec(s)) && named(MONTHS, m[1], 3) >= 0) return coming(named(MONTHS, m[1], 3), Number(m[2]), Number(m[3]));
    if ((m = /^(\d{1,2})(?:st|nd|rd|th)? ([a-z]+)(?: (\d{4}))?$/.exec(s)) && named(MONTHS, m[2], 3) >= 0) return coming(named(MONTHS, m[2], 3), Number(m[1]), Number(m[3]));
    return null;
  };
  const readTime = (s) => {
    const m = /^(?:(\d*\.?\d+) ?(?:h|hrs?|hours?))? ?(?:(\d{1,4}) ?(?:m|mins?|minutes?))?$/.exec(s);
    const n = m && s ? Math.round(Number(m[1] || 0) * 60) + Number(m[2] || 0) : 0;
    return n >= 1 && n <= 60000 ? n : null;
  };

  const out = {};
  let words = text.trim().split(/\s+/).filter(Boolean);
  const take = (sign, read) => { words = words.filter((w) => !(w.length > 1 && w[0] === sign && read(w.slice(1).replace(/[,.;]$/, '')))); };
  take('#', (w) => { if (out.project || /^\d+$/.test(w)) return false; out.project = closest(projects, w); return !!out.project; });
  take('@', (w) => { if (out.who) return false; const list = members(out.project || project); out.who = w.toLowerCase() === 'me' ? list.find((x) => x.id === me) : closest(list, w); return !!out.who; });
  take('!', (w) => { const p = ['low', 'medium', 'high'].find((x) => x === w.toLowerCase() || x[0] === w.toLowerCase()); if (out.priority || !p) return false; out.priority = p; return true; });

  for (let found = true; found;) {
    found = false;
    for (let n = Math.min(3, words.length - 1); n > 0 && !found; n--) {
      const s = words.slice(-n).join(' ').toLowerCase().replace(/[,.;]$/, ''), every = /^every (\w+)$/.exec(s);
      const set = {};
      if (!out.repeat && Object.hasOwn(REPEATS, s)) set.repeat = REPEATS[s];
      else if (!out.repeat && !out.due && every && weekday(every[1])) Object.assign(set, { repeat: 'weekly', due: plus(weekday(every[1])) });
      else if (!out.due && readDate(s)) set.due = readDate(s);
      else if (!out.estimate && readTime(s)) set.estimate = readTime(s);
      if (!Object.keys(set).length) continue;
      Object.assign(out, set); words = words.slice(0, -n); found = true;
      // "by Friday", "for 2h"
      if (words.length > 1 && (set.due && !set.repeat ? ['by', 'on', 'due'] : set.estimate ? ['for'] : []).includes(words.at(-1).toLowerCase())) words.pop();
    }
  }
  return { ...out, title: words.join(' ') };
}
if (typeof module !== 'undefined') module.exports = { parseQuick };
