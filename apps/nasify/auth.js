// User accounts: scrypt password hashes + HMAC-signed session cookies.
// Accounts live in DATA_DIR/users.json; each user's music data in DATA_DIR/users/<name>.json.
// Manage from the command line with users.js (`sudo nasify-user ...` on the server) or in Settings as an admin.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const COOKIE = 'nasify_session';
const SESSION_DAYS = 30;
const MAX_FAILS = 10;               // per IP per window
const FAIL_WINDOW_MS = 15 * 60e3;
const SCRYPT = { N: 16384, r: 8, p: 1 };

export const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{0,31}$/;
export const normName = (n) => String(n || '').trim().toLowerCase();
export const MIN_PASSWORD = 8;

export function usersFile(dataDir) { return path.join(dataDir, 'users.json'); }

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return { salt: salt.toString('base64'), hash: crypto.scryptSync(password, salt, 64, SCRYPT).toString('base64') };
}
function checkPassword(rec, password) {
  const h = crypto.scryptSync(String(password || ''), Buffer.from(rec.salt, 'base64'), 64, SCRYPT);
  return crypto.timingSafeEqual(h, Buffer.from(rec.hash, 'base64'));
}

// ---------------------------------------------------------------- account store (shared by server + CLI)
export function createStore(dataDir) {
  const file = usersFile(dataDir);
  let cache = null, cacheMtime = -1, checkedAt = 0;

  function load(force = false) {
    const now = Date.now();
    if (!force && cache && now - checkedAt < 2000) return cache;
    checkedAt = now;
    try {
      const m = fs.statSync(file).mtimeMs;
      if (m !== cacheMtime || force) { cache = JSON.parse(fs.readFileSync(file, 'utf8')); cacheMtime = m; }
    } catch {
      cache = { secret: crypto.randomBytes(32).toString('base64'), users: {} };
      cacheMtime = -1;
    }
    return cache;
  }
  function save(data) {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 1), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
    cache = data; cacheMtime = fs.statSync(file).mtimeMs; checkedAt = Date.now();
  }

  const validate = (name, password) => {
    if (!USERNAME_RE.test(name)) throw new Error('Usernames are 1–32 characters: letters, numbers, dot, dash or underscore.');
    if (password != null && String(password).length < MIN_PASSWORD) throw new Error(`Passwords need at least ${MIN_PASSWORD} characters.`);
  };

  return {
    load,
    list() {
      return Object.entries(load(true).users).map(([name, u]) => ({ name, admin: !!u.admin, created: u.created, lastLogin: u.lastLogin || 0 }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    get(name) { return load().users[normName(name)] || null; },
    count() { return Object.keys(load().users).length; },
    add(name, password, admin = false) {
      name = normName(name); validate(name, password);
      const d = load(true);
      if (d.users[name]) throw new Error(`User "${name}" already exists.`);
      d.users[name] = { ...hashPassword(password), admin: !!admin, ver: 1, created: Date.now() };
      save(d);
      return name;
    },
    // Changing a password bumps `ver`, which signs that user out everywhere.
    setPassword(name, password) {
      name = normName(name); validate(name, password);
      const d = load(true);
      if (!d.users[name]) throw new Error(`No user "${name}".`);
      Object.assign(d.users[name], hashPassword(password), { ver: (d.users[name].ver || 1) + 1 });
      save(d);
    },
    // Bumping `ver` invalidates every session cookie this user has.
    signOutEverywhere(name) {
      name = normName(name);
      const d = load(true);
      if (!d.users[name]) throw new Error(`No user "${name}".`);
      d.users[name].ver = (d.users[name].ver || 1) + 1;
      save(d);
    },
    touch(name) {
      const d = load(true), u = d.users[normName(name)];
      if (u) { u.lastLogin = Date.now(); save(d); }
    },
    setAdmin(name, admin) {
      name = normName(name);
      const d = load(true);
      if (!d.users[name]) throw new Error(`No user "${name}".`);
      if (!admin && d.users[name].admin && Object.values(d.users).filter((u) => u.admin).length === 1) throw new Error('There must be at least one admin.');
      d.users[name].admin = !!admin;
      save(d);
    },
    remove(name) {
      name = normName(name);
      const d = load(true);
      if (!d.users[name]) throw new Error(`No user "${name}".`);
      if (d.users[name].admin && Object.values(d.users).filter((u) => u.admin).length === 1) throw new Error("You can't delete the only admin.");
      delete d.users[name];
      save(d);
    },
    verify(name, password) {
      const u = load().users[normName(name)];
      if (!u) { checkPassword({ salt: 'AAAAAAAAAAAAAAAAAAAAAA==', hash: Buffer.alloc(64).toString('base64') }, password); return false; } // same timing
      return checkPassword(u, password);
    },
  };
}

// ---------------------------------------------------------------- sessions + login (server side)
export function createAuth(dataDir) {
  const store = createStore(dataDir);
  const sign = (payload) => crypto.createHmac('sha256', Buffer.from(store.load().secret, 'base64')).update(payload).digest('base64url');

  function cookies(req) {
    const out = {};
    for (const part of (req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
  }
  const secure = (req) => req.headers['x-forwarded-proto'] === 'https';
  // Scope the cookie to the app's URL prefix (Apache sends X-Forwarded-Prefix: /music) so every
  // response sets the same cookie, wherever in the app it comes from.
  const cookiePath = (req) => { const p = String(req.headers['x-forwarded-prefix'] || '/'); return /^\/[\w\-/]*$/.test(p) ? p : '/'; };
  const attrs = (req) => `Path=${cookiePath(req)}; HttpOnly; SameSite=Lax${secure(req) ? '; Secure' : ''}`;

  // token = base64url(name).ver.expiry.sig
  function makeCookie(req, name) {
    const u = store.get(name);
    const payload = `${Buffer.from(name).toString('base64url')}.${u.ver || 1}.${Date.now() + SESSION_DAYS * 86400e3}`;
    return `${COOKIE}=${payload}.${sign(payload)}; Max-Age=${SESSION_DAYS * 86400}; ${attrs(req)}`;
  }

  // Returns { name, admin } or null.
  function sessionUser(req) {
    const tok = cookies(req)[COOKIE];
    if (!tok) return null;
    const i = tok.lastIndexOf('.');
    if (i < 0) return null;
    const payload = tok.slice(0, i), sig = tok.slice(i + 1);
    const want = Buffer.from(sign(payload)), got = Buffer.from(sig);
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
    const [n64, ver, exp] = payload.split('.');
    if (!(Number(exp) > Date.now())) return null;
    const name = Buffer.from(n64 || '', 'base64url').toString();
    const u = store.get(name);
    if (!u || String(u.ver || 1) !== ver) return null;
    return { name, admin: !!u.admin };
  }

  // ---- brute-force protection
  const fails = new Map();
  const clientIP = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
  function recentFails(ip) {
    const now = Date.now();
    const list = (fails.get(ip) || []).filter((t) => now - t < FAIL_WINDOW_MS);
    if (list.length) fails.set(ip, list); else fails.delete(ip);
    return list;
  }

  function login(req, username, password) {
    if (!store.count()) return { ok: false, status: 503, error: 'No accounts exist yet. On the server run: sudo nasify-user add <name> --admin' };
    const ip = clientIP(req);
    const list = recentFails(ip);
    if (list.length >= MAX_FAILS) {
      const wait = Math.ceil((FAIL_WINDOW_MS - (Date.now() - list[0])) / 60e3);
      return { ok: false, status: 429, error: `Too many attempts. Try again in ${wait} min.` };
    }
    const name = normName(username);
    if (!store.verify(name, password)) {
      list.push(Date.now()); fails.set(ip, list);
      console.warn(`[auth] failed login for "${name.slice(0, 40)}" from ${ip}`);
      return { ok: false, status: 401, error: 'Incorrect username or password.' };
    }
    fails.delete(ip);
    try { store.touch(name); } catch {}
    return { ok: true, cookie: makeCookie(req, name) };
  }

  const logoutCookie = (req) => `${COOKIE}=; Max-Age=0; ${attrs(req)}`;

  return { store, sessionUser, login, logoutCookie, makeCookie };
}
