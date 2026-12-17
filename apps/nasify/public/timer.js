'use strict';
/* Sleep timer: stops the music after a set time (fading out over the last 20 seconds) or at the end of the current song.
   Loaded before app.js; uses its globals (audio, cur, menu, toast, $) at call time. */

const SLEEP_FADE = 20;   // seconds
let sleep = null;        // { mode: 'time', end: ms } | { mode: 'song' }
let sleepTick = null, sleepVol = null;

function sleepRemaining() { return sleep?.mode === 'time' ? Math.max(0, (sleep.end - Date.now()) / 1000) : 0; }
const fmtLeft = (s) => (s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`);

function setSleep(mode, minutes = 0) {
  clearSleep(false);
  if (mode === 'time') sleep = { mode, end: Date.now() + minutes * 60000 };
  else if (mode === 'song') sleep = { mode };
  if (!sleep) return;
  toast(mode === 'song' ? 'Music will stop at the end of this song' : `Music will stop in ${minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60} hour${minutes > 60 ? 's' : ''}` : `${minutes} minutes`}`);
  sleepTick = setInterval(sleepCheck, 500);
  renderSleepBtn();
}
// restore: put the volume back where it was before a fade
function clearSleep(restore = true) {
  clearInterval(sleepTick); sleepTick = null;
  if (restore && sleepVol != null) audio.volume = sleepVol;
  sleepVol = null; sleep = null;
  renderSleepBtn();
}
function sleepCheck() {
  if (!sleep) return;
  if (sleep.mode === 'time') {
    const left = sleepRemaining();
    if (left <= SLEEP_FADE && !audio.paused) {
      if (sleepVol == null) sleepVol = audio.volume;
      audio.volume = Math.max(0, sleepVol * (left / SLEEP_FADE));
    }
    if (left <= 0) sleepStop();
  }
  renderSleepBtn();
}
function sleepStop() {
  audio.pause();
  const vol = sleepVol;
  clearSleep(false);
  if (vol != null) audio.volume = vol;   // back to normal for next time
  toast('Sleep timer: music stopped');
}
// Called by the player when a song finishes: true means "don't go on to the next one".
function sleepAtSongEnd() {
  if (sleep?.mode !== 'song') return false;
  sleepStop();
  return true;
}
function renderSleepBtn() {
  const b = document.getElementById('sleep-btn');
  if (!b) return;
  b.classList.toggle('on', !!sleep);
  const lbl = sleep ? (sleep.mode === 'song' ? 'end of song' : fmtLeft(sleepRemaining())) : '';
  b.title = sleep ? `Sleep timer: stops ${sleep.mode === 'song' ? 'at the end of this song' : `in ${lbl}`}` : 'Sleep timer';
  const t = b.querySelector('.sleep-left');
  if (t) t.textContent = sleep?.mode === 'time' ? lbl : sleep ? '♪' : '';
}
function sleepMenu(e) {
  const r = e.currentTarget.getBoundingClientRect();
  const opt = (m) => ({ text: m >= 60 ? `${m / 60} hour${m > 60 ? 's' : ''}` : `${m} minutes`, fn: () => setSleep('time', m) });
  menu(r.left, Math.max(8, r.top - 340), [
    { label: sleep ? `Stops ${sleep.mode === 'song' ? 'at the end of this song' : `in ${fmtLeft(sleepRemaining())}`}` : 'Stop playing after…' },
    ...[5, 15, 30, 45, 60, 90, 120].map(opt),
    { text: 'End of this song', fn: () => setSleep('song') },
    ...(sleep ? ['-', { text: 'Turn off sleep timer', fn: () => { clearSleep(); toast('Sleep timer off'); } }] : []),
  ]);
}
