// Manage Nasify accounts from the command line.
//   node users.js list
//   node users.js add <name> [--admin]     (asks for a password)
//   node users.js passwd <name>            (asks for a password; signs that user out everywhere)
//   node users.js admin <name> on|off
//   node users.js delete <name>
// On the server use the wrapper:  sudo nasify-user <command> ...
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore, normName, MIN_PASSWORD } from './auth.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const store = createStore(DATA_DIR);

// Read a password with the terminal in raw mode: shows * per character, handles
// backspace, paste and Ctrl+C. (readline's prompt got wiped in some terminals.)
function ask(question) {
  return new Promise((resolve) => {
    const { stdin, stdout } = process;
    stdout.write(question);
    let value = '';
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.off('data', onData); stdin.setRawMode(false); stdin.pause();
          stdout.write('\n');
          return resolve(value);
        }
        if (ch === '\u0003') { stdin.setRawMode(false); stdout.write('\nCancelled. Nothing changed.\n'); process.exit(130); }
        if (ch === '\u007f' || ch === '\b') { if (value) { value = value.slice(0, -1); stdout.write('\b \b'); } continue; }
        if (ch === '\u0015') { stdout.write('\b \b'.repeat(value.length)); value = ''; continue; } // Ctrl+U
        if (ch < ' ') continue;
        value += ch; stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}
async function askPassword(name) {
  if (!process.stdin.isTTY) throw new Error('Run this in a terminal so the password can be typed without echoing.');
  const a = await ask(`Password for ${name}: `);
  if (a.length < MIN_PASSWORD) throw new Error(`Use at least ${MIN_PASSWORD} characters.`);
  if (a !== await ask('Repeat password: ')) throw new Error('Passwords did not match. Nothing changed.');
  return a;
}

const [cmd, rawName, ...rest] = process.argv.slice(2);
const name = normName(rawName);
try {
  switch (cmd) {
    case 'list': {
      const users = store.list();
      if (!users.length) console.log('No accounts yet. Create one with: add <name> --admin');
      for (const u of users) console.log(`${u.name}${u.admin ? '  (admin)' : ''}`);
      break;
    }
    case 'add': {
      if (!rawName) throw new Error('Usage: add <name> [--admin]');
      const first = store.count() === 0;
      const admin = rest.includes('--admin') || first;
      store.add(name, await askPassword(name), admin);
      // The very first account inherits playlists/likes from the old single-user version.
      const legacy = path.join(DATA_DIR, 'user.json');
      const dest = path.join(DATA_DIR, 'users', `${name}.json`);
      if (first && fs.existsSync(legacy) && !fs.existsSync(dest)) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(legacy, dest);
        console.log('Moved the existing playlists and liked songs to this account.');
      }
      console.log(`Created ${name}${admin ? ' (admin)' : ''}.`);
      break;
    }
    case 'passwd':
      if (!rawName) throw new Error('Usage: passwd <name>');
      if (!store.get(name)) throw new Error(`No user "${name}".`);
      store.setPassword(name, await askPassword(name));
      console.log(`Password changed for ${name}. Their other sessions have been signed out.`);
      break;
    case 'admin':
      if (!rawName || !['on', 'off'].includes(rest[0])) throw new Error('Usage: admin <name> on|off');
      store.setAdmin(name, rest[0] === 'on');
      console.log(`${name} is ${rest[0] === 'on' ? 'now' : 'no longer'} an admin.`);
      break;
    case 'delete':
      if (!rawName) throw new Error('Usage: delete <name>');
      store.remove(name);
      fs.rmSync(path.join(DATA_DIR, 'users', `${name}.json`), { force: true });
      console.log(`Deleted ${name} and their playlists.`);
      break;
    default:
      console.log('Usage: list | add <name> [--admin] | passwd <name> | admin <name> on|off | delete <name>');
      process.exit(cmd ? 1 : 0);
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
