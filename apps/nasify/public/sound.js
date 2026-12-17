'use strict';
/* Sound effects for music playback, done in the browser with the Web Audio API:
   a 10-band equalizer with presets, spatial modes (wider stereo, headphone crossfeed, room / concert hall),
   volume leveling, and a limiter so boosts don't distort. Settings are per user (U.prefs.sound).
   Loaded before app.js; uses its globals (audio, U, savePrefs, $, $$, esc, toast) at call time. */

const EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const EQ_PRESETS = [
  ['flat', 'Flat', [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
  ['bass', 'Bass boost', [6, 5, 4, 2, 0, 0, 0, 0, 0, 0]],
  ['treble', 'Treble boost', [0, 0, 0, 0, 0, 0, 1.5, 3, 4.5, 5.5]],
  ['rock', 'Rock', [4, 3, 1.5, 0, -1, -1, 0, 1.5, 3, 3.5]],
  ['pop', 'Pop', [-1, 1, 2.5, 3.5, 2.5, 0, -1, -1, 0, 1]],
  ['vocal', 'Vocals', [-2, -2, -1, 1, 3, 3.5, 3, 1.5, 0, -1]],
  ['country', 'Country', [1, 1.5, 1, 0, 0, 1, 2, 2.5, 2, 1]],
  ['jazz', 'Jazz', [3, 2, 1, 1.5, -1, -1, 0, 1, 2, 3]],
  ['classical', 'Classical', [3, 2, 1, 0, 0, 0, -1, 0, 2, 3]],
  ['electronic', 'Electronic', [5, 4, 1, 0, -2, 0.5, 0, 1, 3.5, 4.5]],
  ['loudness', 'Loudness (quiet listening)', [5, 3.5, 1, 0, -1, 0, 0, 0, 2.5, 4]],
  ['small', 'Small speakers / laptop', [-6, -3, 1.5, 3, 2, 0, 0, 1, 2, 1]],
];
const SPATIAL = [
  ['off', 'Off', 'The music as recorded.'],
  ['wide', 'Wide stereo', 'Spreads the sound out further left and right.'],
  ['crossfeed', 'Headphone crossfeed', 'Blends a little of each side into the other, like speakers in a room. Easier on the ears for old hard-panned stereo.'],
  ['room', 'Room', 'Adds a small room around the music.'],
  ['hall', 'Concert hall', 'Adds a large, live-sounding space.'],
];
const SOUND_DEFAULT = { on: false, preset: 'flat', bands: EQ_PRESETS[0][2].slice(), spatial: 'off', level: false };

let SFX = null;   // the audio graph, built the first time an effect is turned on
const soundCfg = () => ({ ...SOUND_DEFAULT, ...(U.prefs?.sound || {}) });
const soundActive = (c) => c.on && (c.bands.some((b) => b) || c.spatial !== 'off' || c.level);

function buildSound() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  // iPhone/iPad: without this, effects-processed sound obeys the silent switch and goes quiet
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
  const ctx = new AC();
  const src = ctx.createMediaElementSource(audio);   // from now on the music plays through this graph
  const pre = ctx.createGain();
  const eq = EQ_FREQS.map((f, i) => {
    const b = ctx.createBiquadFilter();
    b.type = i === 0 ? 'lowshelf' : i === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
    b.frequency.value = f; b.Q.value = 1.4; b.gain.value = 0;
    return b;
  });
  for (let i = 0; i < eq.length - 1; i++) eq[i].connect(eq[i + 1]);
  pre.connect(eq[0]);
  const spIn = ctx.createGain(), spOut = ctx.createGain();
  eq[eq.length - 1].connect(spIn);
  const lev = ctx.createDynamicsCompressor();
  lev.threshold.value = -26; lev.knee.value = 24; lev.ratio.value = 3.5; lev.attack.value = 0.008; lev.release.value = 0.3;
  const levGain = ctx.createGain(); levGain.gain.value = 1.4;   // make-up gain after leveling
  const lim = ctx.createDynamicsCompressor();
  lim.threshold.value = -1.5; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.1;
  lim.connect(ctx.destination);
  // resume the audio engine on any user action (browsers start it paused until the user interacts)
  // ('interrupted' is Safari's state after a phone call or the screen locking)
  const wake = () => { if (ctx.state !== 'running' && ctx.state !== 'closed') ctx.resume().catch(() => {}); };
  ['pointerdown', 'keydown', 'touchend'].forEach((e) => document.addEventListener(e, wake, { capture: true }));
  audio.addEventListener('play', wake);
  // If the audio engine still isn't running once music plays, the music would be silent: say how to fix it.
  audio.addEventListener('playing', () => setTimeout(() => {
    if (!audio.paused && ctx.state !== 'running') { wake(); toast('Tap anywhere to turn the sound on'); }
  }, 1200));
  return { ctx, src, pre, eq, spIn, spOut, lev, levGain, lim, spatialNodes: [], wired: null, impulses: {} };
}

// Impulse response for the room / hall: decaying noise, different in each ear so it sounds spacious.
function impulse(ctx, seconds, decay) {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
  }
  return buf;
}

function wireSpatial(mode) {
  const S = SFX, ctx = S.ctx;
  S.spIn.disconnect();
  S.spatialNodes.forEach((n) => n.disconnect());
  S.spatialNodes = [];
  const keep = (...n) => (S.spatialNodes.push(...n), n[0]);
  if (mode === 'wide' || mode === 'crossfeed') {
    const split = keep(ctx.createChannelSplitter(2)), merge = keep(ctx.createChannelMerger(2));
    S.spIn.connect(split);
    // left out = a*L + b*R, right out = b*L + a*R
    const mk = (from, to, g, extra) => {
      const gain = keep(ctx.createGain()); gain.gain.value = g;
      let node = gain;
      if (extra) { extra.forEach((x) => keep(x)); split.connect(extra[0], from); for (let i = 0; i < extra.length - 1; i++) extra[i].connect(extra[i + 1]); extra[extra.length - 1].connect(gain); }
      else split.connect(gain, from);
      node.connect(merge, 0, to);
    };
    if (mode === 'wide') {
      const w = 1.7, a = (1 + w) / 2, b = (1 - w) / 2;
      mk(0, 0, a * 0.8); mk(1, 0, b * 0.8); mk(1, 1, a * 0.8); mk(0, 1, b * 0.8);
    } else {
      const lp = () => { const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 700; return f; };
      const dl = () => { const d = ctx.createDelay(0.01); d.delayTime.value = 0.0003; return d; };
      mk(0, 0, 0.8); mk(1, 1, 0.8);
      mk(1, 0, 0.3, [dl(), lp()]); mk(0, 1, 0.3, [dl(), lp()]);
    }
    merge.connect(S.spOut);
  } else if (mode === 'room' || mode === 'hall') {
    const conv = keep(ctx.createConvolver());
    conv.buffer = S.impulses[mode] ||= mode === 'room' ? impulse(ctx, 0.9, 3.5) : impulse(ctx, 2.6, 2.6);
    const dry = keep(ctx.createGain()), wet = keep(ctx.createGain());
    dry.gain.value = 0.9; wet.gain.value = mode === 'room' ? 0.22 : 0.32;
    S.spIn.connect(dry); S.spIn.connect(conv); conv.connect(wet);
    dry.connect(S.spOut); wet.connect(S.spOut);
  } else S.spIn.connect(S.spOut);
}

// Apply the current settings. The graph is only created once an effect is turned on;
// after that, "off" routes the music straight through untouched.
function applySound() {
  const c = soundCfg();
  if (!SFX) { if (!soundActive(c)) return; SFX = buildSound(); if (!SFX) { toast('This browser does not support sound effects.'); return; } }
  const S = SFX;
  [S.src, S.spOut, S.lev, S.levGain].forEach((n) => n.disconnect());
  if (!soundActive(c)) { S.src.connect(S.ctx.destination); return; }
  S.src.connect(S.pre);
  // lower the input by part of the largest boost, so boosted bands have headroom before the limiter
  const maxBoost = Math.max(0, ...c.bands);
  S.pre.gain.value = Math.pow(10, (-maxBoost * 0.6) / 20);
  S.eq.forEach((b, i) => b.gain.setTargetAtTime(c.bands[i] || 0, S.ctx.currentTime, 0.02));
  wireSpatial(c.spatial);
  if (c.level) { S.spOut.connect(S.lev); S.lev.connect(S.levGain); S.levGain.connect(S.lim); }
  else S.spOut.connect(S.lim);
  if (S.ctx.state === 'suspended' && !audio.paused) S.ctx.resume().catch(() => {});
}

function saveSound(patch) {
  const c = { ...soundCfg(), ...patch };
  savePrefs({ sound: c });
  applySound();
  renderSoundBtn();
}
function renderSoundBtn() {
  const b = document.getElementById('sound-btn');
  if (b) b.classList.toggle('on', soundActive(soundCfg()));
}

// The panel: used in the player-bar popover and on the Settings page.
function renderSoundPanel(box) {
  const c = soundCfg();
  const presetName = EQ_PRESETS.find((p) => p[0] === c.preset)?.[1] || 'Custom';
  const fLabel = (f) => (f >= 1000 ? `${f / 1000}k` : String(f));
  box.innerHTML = `
    <div class="snd-head"><label class="switch"><input type="checkbox" id="snd-on" ${c.on ? 'checked' : ''}><span></span></label>
      <div><div class="lbl">Sound effects ${c.on ? 'on' : 'off'}</div><div class="hint">For music only. Saved to your account.</div></div></div>
    <div class="snd-body ${c.on ? '' : 'off'}">
      <div class="snd-row"><span class="lbl">Equalizer</span>
        <select id="snd-preset" class="field">${EQ_PRESETS.map(([k, n]) => `<option value="${k}" ${k === c.preset ? 'selected' : ''}>${esc(n)}</option>`).join('')}${c.preset === 'custom' ? '<option value="custom" selected>Custom</option>' : ''}</select></div>
      <div class="eqz">${EQ_FREQS.map((f, i) => `<label class="eqb"><span class="v">${c.bands[i] > 0 ? '+' : ''}${c.bands[i]}</span>
        <input type="range" min="-12" max="12" step="0.5" value="${c.bands[i]}" data-i="${i}" aria-label="${fLabel(f)} Hz"><span class="f">${fLabel(f)}</span></label>`).join('')}</div>
      <div class="snd-row"><span class="lbl">Spatial sound</span>
        <select id="snd-spatial" class="field">${SPATIAL.map(([k, n]) => `<option value="${k}" ${k === c.spatial ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div>
      <div class="hint" id="snd-sp-hint">${esc(SPATIAL.find((s) => s[0] === c.spatial)?.[2] || '')}</div>
      <label class="snd-row chk"><input type="checkbox" id="snd-level" ${c.level ? 'checked' : ''}> <span><b>Even out volume</b>: quiet songs and passages come up, loud ones come down. Good for mixed playlists and car or party listening.</span></label>
      <div class="hint">Equalizer: ${esc(presetName)}. Boosts are kept from distorting automatically. On iPhone and iPad, music may pause when the screen locks while effects are on.</div>
    </div>`;
  const redraw = () => renderSoundPanel(box);
  $('#snd-on', box).onchange = (e) => { saveSound({ on: e.target.checked }); redraw(); };
  $('#snd-preset', box).onchange = (e) => { const p = EQ_PRESETS.find((x) => x[0] === e.target.value); if (p) { saveSound({ preset: p[0], bands: p[2].slice(), on: true }); redraw(); } };
  $('#snd-spatial', box).onchange = (e) => { saveSound({ spatial: e.target.value, on: true }); redraw(); };
  $('#snd-level', box).onchange = (e) => { saveSound({ level: e.target.checked, on: true }); redraw(); };
  $$('.eqz input', box).forEach((r) => {
    r.oninput = () => {
      const bands = soundCfg().bands.slice(); bands[+r.dataset.i] = Number(r.value);
      r.parentElement.querySelector('.v').textContent = `${bands[+r.dataset.i] > 0 ? '+' : ''}${bands[+r.dataset.i]}`;
      const match = EQ_PRESETS.find((p) => p[2].every((v, i) => v === bands[i]));
      saveSound({ bands, preset: match ? match[0] : 'custom', on: true });
    };
    r.onchange = redraw;
    r.ondblclick = () => { r.value = 0; r.oninput(); redraw(); };
  });
}

function toggleSoundPanel() {
  let p = document.getElementById('sound-panel');
  if (p && !p.hidden) { p.hidden = true; $('#sound-btn')?.classList.remove('open'); return; }
  if (!p) {
    p = document.createElement('div'); p.id = 'sound-panel'; p.className = 'sound-pop';
    document.body.appendChild(p);
    document.addEventListener('pointerdown', (e) => {
      if (!p.hidden && !p.contains(e.target) && !e.target.closest('#sound-btn')) { p.hidden = true; $('#sound-btn')?.classList.remove('open'); }
    });
  }
  p.hidden = false;
  $('#sound-btn')?.classList.add('open');
  renderSoundPanel(p);
}
