'use strict';
// Sends plain-text email through an SMTP account, with nothing but Node's own sockets.
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');

class MailError extends Error {}
const encoded = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : (s.match(/.{1,12}/gsu) || []).map((x) => `=?UTF-8?B?${Buffer.from(x).toString('base64')}?=`).join('\r\n '));
const oneLine = (s) => String(s).replace(/[\r\n\0]+/g, ' ').trim();

// cfg: { host, port, security: 'tls' | 'starttls' | 'none', user, pass, from }
async function send(cfg, { to, subject, text }) {
  if ([to, cfg.from].some((a) => /[\s<>\0]/.test(a))) throw new MailError('An email address is not valid.');
  let socket = null, buffer = '', lines = [], waiting = null, dead = null;
  const settle = () => {
    if (!waiting) return;
    const end = lines.findIndex((l) => /^\d{3}( |$)/.test(l));
    const w = waiting;
    if (end >= 0) { waiting = null; w.resolve(lines.splice(0, end + 1)); } else if (dead) { waiting = null; w.reject(dead); }
  };
  const die = (e) => { dead ||= e instanceof MailError ? e : new MailError(`Could not reach the mail server: ${e.message}`); settle(); };
  const listen = (s) => {
    s.setTimeout(20000, () => { die(new MailError('The mail server did not answer in time.')); s.destroy(); });
    s.on('data', (d) => { buffer += d.toString('latin1'); if (buffer.length > 1e5) { die(new MailError('The mail server sent too much.')); return s.destroy(); } const all = buffer.split(/\r?\n/); buffer = all.pop(); lines.push(...all); settle(); });
    s.on('error', die); s.on('close', () => die(new MailError('The mail server closed the connection.')));
    return s;
  };
  const answer = () => new Promise((resolve, reject) => { waiting = { resolve, reject }; settle(); });
  const say = async (line, ...good) => {
    if (line !== null) socket.write(`${line}\r\n`);
    const got = await answer(), code = Number(got[0].slice(0, 3));
    if (!good.includes(code)) throw new MailError(code === 535 || code === 534 ? 'The mail server refused the username or password.' : `The mail server said: ${got.map((l) => l.slice(4)).join(' ').slice(0, 200)}`);
    return got;
  };
  try {
    socket = listen(cfg.security === 'tls' ? tls.connect({ host: cfg.host, port: cfg.port, servername: net.isIP(cfg.host) ? '' : cfg.host }) : net.connect({ host: cfg.host, port: cfg.port }));
    await say(null, 220);
    let can = await say('EHLO tasktracker', 250);
    if (cfg.security === 'starttls') {
      await say('STARTTLS', 220);
      const plain = socket;
      for (const e of ['data', 'error', 'close', 'timeout']) plain.removeAllListeners(e);
      plain.setTimeout(0); lines = []; buffer = ''; // nothing said before encryption counts
      socket = listen(tls.connect({ socket: plain, servername: net.isIP(cfg.host) ? '' : cfg.host }));
      can = await say('EHLO tasktracker', 250);
    }
    if (cfg.user) {
      if (cfg.security === 'none') throw new MailError('A password is never sent without encryption.');
      const b64 = (s) => Buffer.from(s).toString('base64'), ways = can.find((l) => /^250[ -]AUTH/i.test(l)) || '';
      if (/\bPLAIN\b/i.test(ways) || !/\bLOGIN\b/i.test(ways)) await say(`AUTH PLAIN ${b64(`\0${cfg.user}\0${cfg.pass}`)}`, 235);
      else { await say('AUTH LOGIN', 334); await say(b64(cfg.user), 334); await say(b64(cfg.pass), 235); }
    }
    await say(`MAIL FROM:<${cfg.from}>`, 250);
    await say(`RCPT TO:<${to}>`, 250, 251);
    await say('DATA', 354);
    const body = Buffer.from(text.replace(/\r?\n/g, '\r\n')).toString('base64').replace(/.{76}/g, '$&\r\n');
    await say([`From: TaskTracker <${cfg.from}>`, `To: <${to}>`, `Subject: ${encoded(oneLine(subject).slice(0, 200))}`, `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
      `Message-ID: <${crypto.randomUUID()}@${cfg.from.split('@')[1]}>`, 'Auto-Submitted: auto-generated', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', body, '.'].join('\r\n'), 250);
    socket.write('QUIT\r\n');
  } finally { if (socket) { socket.on('error', () => {}); socket.end(); setTimeout(() => socket.destroy(), 1000).unref(); } }
}
module.exports = { send, MailError };
