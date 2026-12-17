'use strict';
/* Videos (#/videos) and the video player (#/video/<id>).
   Loaded before app.js; uses its globals ($, $$, esc, fmt, api, go, toast, audio, onLeave, dragBar, setBar, ICON) at call time. */

let videoList = null;          // cached /api/videos result
let vState = { q: '', tab: 'all' };

async function loadVideos(force = false) {
  if (!videoList || force) videoList = await api('videos');
  return videoList;
}
const resLabel = (v) => (v.h >= 1500 || v.w >= 3000 ? '4K' : v.h >= 1000 || v.w >= 1800 ? 'HD 1080p' : v.h >= 700 || v.w >= 1200 ? 'HD 720p' : v.h ? 'SD' : '');
function vThumb(v) {
  const h = [...v.id].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 0);
  return `<div class="vthumb" style="background:linear-gradient(135deg,hsl(${h},35%,28%),hsl(${(h + 50) % 360},35%,14%))">
    <svg viewBox="0 0 24 24"><path d="M4 5h11a2 2 0 0 1 2 2v2.5l5-3v11l-5-3V17a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"/></svg>
    ${v.thumb ? `<img loading="lazy" alt="" src="api/video/${v.id}/thumb" onerror="this.remove()">` : ''}
    <span class="vdur">${fmt(v.dur)}</span></div>`;
}
const vCard = (v) => `<a class="vcard" href="#/video/${v.id}">${vThumb(v)}
  <div class="t" title="${esc(v.title)}">${esc(v.song || v.title)}</div>
  <div class="s">${esc([v.artist, v.year || '', resLabel(v)].filter(Boolean).join(' • '))}</div></a>`;

async function renderVideos(el) {
  el.innerHTML = '<div class="page videos"><h1>Videos</h1><div class="spinner"></div></div>';
  let d;
  try { d = await loadVideos(true); } catch (e) { $('.page', el).innerHTML = `<h1>Videos</h1><p class="hint">Couldn't load videos: ${esc(e.message)}</p>`; return; }
  if (!el.isConnected || route.name !== 'videos') return;
  const items = d.items;
  if (!items.length) {
    $('.page', el).innerHTML = `<h1>Videos</h1><div class="empty"><h2>${d.running ? 'Looking for videos…' : 'No videos found'}</h2>
      <p>${d.running ? 'The server is going through the music videos folder. This takes a while the first time.' : 'Videos come from the "02a. Music Videos" folder on the NAS.'}</p></div>`;
    if (d.running) setTimeout(() => route.name === 'videos' && render(), 8000);
    return;
  }
  const collections = [...items.reduce((m, v) => (v.collection && m.set(v.collection, (m.get(v.collection) || 0) + 1), m), new Map())].filter(([, n]) => n >= 3).sort((a, b) => a[0].localeCompare(b[0]));
  const tabs = [['all', 'All'], ['clip', 'Music videos'], ['long', 'Concerts & films'], ...collections.map(([c]) => [`c:${c}`, c])];
  if (!tabs.some(([k]) => k === vState.tab)) vState.tab = 'all';
  $('.page', el).innerHTML = `<h1>Videos</h1>
    <p class="hint">${items.length.toLocaleString()} music videos, concerts and documentaries from the NAS.${d.running ? ' Still looking for more…' : ''}</p>
    <div class="k-tools"><input class="field" id="v-q" type="search" placeholder="Search videos" value="${esc(vState.q)}" autocomplete="off"></div>
    <div class="chips v-tabs">${tabs.map(([k, n]) => `<button class="chip ${k === vState.tab ? 'on' : ''}" data-tab="${esc(k)}">${esc(n)}</button>`).join('')}</div>
    <div id="v-grid"></div>`;
  const draw = () => {
    const q = norm(vState.q).trim().split(/\s+/).filter(Boolean);
    const list = items.filter((v) => (vState.tab === 'all' || v.kind === vState.tab || `c:${v.collection}` === vState.tab)
      && q.every((w) => norm(`${v.title} ${v.collection} ${v.year || ''}`).includes(w)));
    if (vState.tab.startsWith('c:')) list.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
    $('#v-grid', el).innerHTML = list.length ? `<div class="vgrid">${list.map(vCard).join('')}</div>` : '<p class="hint">No videos match.</p>';
  };
  draw();
  let tm;
  $('#v-q', el).oninput = (e) => { vState.q = e.target.value; clearTimeout(tm); tm = setTimeout(draw, 150); };
  $('.v-tabs', el).onclick = (e) => {
    const b = e.target.closest('[data-tab]'); if (!b) return;
    vState.tab = b.dataset.tab;
    $$('.v-tabs .chip', el).forEach((c) => c.classList.toggle('on', c === b));
    draw();
  };
}

// ---------------------------------------------------------------- player
function videoErrorText(v, status) {
  if (status === 503) return 'Too many videos are being converted right now. Wait a moment and press play again.';
  if (v.mode === 'unsupported') return `This video's format (${v.v || 'unknown'}) can't be played in the browser, and this server can't convert it.`;
  if (v.v === 'hevc') return 'This video is in HEVC (H.265). Your browser can\'t play it: it works in Safari, and in Chrome or Edge on computers with HEVC hardware support.';
  return 'The video couldn\'t be played.';
}

async function renderVideo(el) {
  el.innerHTML = '<div class="page"><div class="spinner"></div></div>';
  let v = videoList?.items.find((x) => x.id === route.id);
  try { if (!v) v = await api(`video/${route.id}`); } catch { el.innerHTML = '<div class="page"><div class="empty"><h2>Video not found</h2></div></div>'; return; }
  if (!el.isConnected) return;
  const streamed = v.mode === 'remux' || v.mode === 'transcode';
  const related = (videoList?.items || []).filter((x) => x.id !== v.id && ((v.collection && x.collection === v.collection) || (v.artist && x.artist === v.artist))).slice(0, 24);
  el.innerHTML = `<div class="page video-page">
    <div class="vplayer" tabindex="-1">
      <video playsinline ${streamed ? '' : 'controls'} preload="metadata"></video>
      <div class="vmsg" hidden></div>
      <button class="vbig" hidden title="Play">${ICON.play}<span>Play</span></button>
      ${streamed ? `<div class="vctl">
        <button class="icon-btn" id="v-play" title="Play (space)">${ICON.play}</button>
        <span class="vt" id="v-cur">0:00</span>
        <div class="bar" id="v-seek"><div class="fill"></div><div class="knob"></div></div>
        <span class="vt">${fmt(v.dur)}</span>
        ${v.subs.length ? `<select id="v-cc" title="Subtitles"><option value="-1">Subtitles off</option>${v.subs.map((s, i) => `<option value="${i}">${esc(s)}</option>`).join('')}</select>` : ''}
        <button class="icon-btn" id="v-mute" title="Mute (M)">${ICON.vol}</button>
        <button class="icon-btn" id="v-full" title="Full screen (F)"><svg viewBox="0 0 24 24"><path d="M4 4h6v2H6v4H4zm10 0h6v6h-2V6h-4zM4 14h2v4h4v2H4zm14 0h2v6h-6v-2h4z"/></svg></button>
      </div>` : ''}
    </div>
    <h1 class="vtitle">${esc(v.title)}</h1>
    <div class="hint">${esc([v.collection, v.year || '', fmtLong(v.dur), resLabel(v)].filter(Boolean).join(' • '))}
      ${v.mode === 'transcode' ? ' • converted on the fly, so it can take a few seconds to start and seeking reloads the video' : ''}
      ${v.mode === 'remux' ? ' • streamed in a browser-friendly wrapper; seeking reloads the video' : ''}</div>
    ${related.length ? `<h2 class="sec">${v.collection ? `More from ${esc(v.collection)}` : `More by ${esc(v.artist)}`}</h2><div class="vgrid">${related.map(vCard).join('')}</div>` : ''}
  </div>`;
  const box = $('.vplayer', el), video = $('video', el), msg = $('.vmsg', el);
  let offset = 0, cc = -1;
  const showMsg = (t) => { msg.textContent = t; msg.hidden = !t; };
  const big = $('.vbig', el);
  // Browsers (Safari especially) may refuse to start a video by themselves: then a tap on this button starts it.
  const play = () => video.play().then(() => { big.hidden = true; }).catch((e) => { if (e?.name === 'NotAllowedError' && video.paused) big.hidden = false; });
  big.onclick = () => { big.hidden = true; video.play().catch(() => { big.hidden = false; }); };
  // Say so up front when this browser can't play the format, instead of a black box.
  const type = v.mode === 'transcode' ? 'video/webm; codecs="vp9, opus"' : v.v === 'hevc' ? 'video/mp4; codecs="hvc1.1.6.L120.90"' : '';
  const cantPlay = type && !video.canPlayType(type);
  const setTracks = () => {
    $$('track', video).forEach((t) => t.remove());
    v.subs.forEach((s, i) => {
      const tr = document.createElement('track');
      Object.assign(tr, { kind: 'subtitles', label: s, src: `api/video/${v.id}/subs/${i}?offset=${offset}` });
      video.appendChild(tr);
    });
    setTimeout(() => [...video.textTracks].forEach((t, i) => { t.mode = i === cc ? 'showing' : 'disabled'; }), 0);
  };
  const start = async (t = 0, play = true) => {
    offset = streamed ? Math.max(0, Math.min(t, v.dur - 2)) : 0;
    showMsg('');
    video.src = `api/video/${v.id}/stream${streamed && offset ? `?t=${offset.toFixed(1)}` : ''}`;
    setTracks();
    if (!streamed && t) video.currentTime = t;
    if (play) doPlay();
  };
  const doPlay = () => play();
  video.addEventListener('play', () => { if (!audio.paused) audio.pause(); });
  video.addEventListener('error', async () => {
    if (!video.getAttribute('src')) return;
    let status = 0;
    try { status = (await fetch(video.src, { method: 'HEAD' })).status; } catch {}
    showMsg(videoErrorText(v, status));
  });
  video.addEventListener('waiting', () => { if (streamed && video.currentTime < 0.5) showMsg(v.mode === 'transcode' ? 'Converting…' : 'Loading…'); });
  video.addEventListener('playing', () => { showMsg(''); big.hidden = true; });
  video.addEventListener('play', () => { big.hidden = true; });
  const fullscreen = () => {
    if (document.fullscreenElement) return document.exitFullscreen();
    if (box.requestFullscreen) return box.requestFullscreen().catch(() => {});
    video.webkitEnterFullscreen?.();   // iPhone
  };
  if (streamed) {
    const now = () => offset + (video.currentTime || 0);
    const sync = () => { if (!video.isConnected) return; $('#v-play', el).innerHTML = video.paused ? ICON.play : ICON.pause; $('#v-mute', el).innerHTML = video.muted ? ICON.mute : ICON.vol; };
    let dragging = false;
    video.addEventListener('timeupdate', () => { if (dragging || !video.isConnected) return; setBar($('#v-seek', el), now() / v.dur); $('#v-cur', el).textContent = fmt(now()); });
    ['play', 'pause', 'volumechange'].forEach((e) => video.addEventListener(e, sync));
    dragBar($('#v-seek', el), (f) => { dragging = true; setBar($('#v-seek', el), f); $('#v-cur', el).textContent = fmt(f * v.dur); },
      (f) => { dragging = false; start(f * v.dur); });
    $('#v-play', el).onclick = () => (video.paused ? play() : video.pause());
    video.onclick = () => (video.paused ? play() : video.pause());
    video.ondblclick = fullscreen;
    $('#v-mute', el).onclick = () => { video.muted = !video.muted; };
    $('#v-full', el).onclick = fullscreen;
    const ccSel = $('#v-cc', el);
    if (ccSel) ccSel.onchange = () => { cc = +ccSel.value; [...video.textTracks].forEach((t, i) => { t.mode = i === cc ? 'showing' : 'disabled'; }); };
  }
  const onKey = (e) => {
    if (e.target.matches('input, textarea, select')) return;
    const seek = (d) => { const t = (streamed ? offset + video.currentTime : video.currentTime) + d; streamed ? start(Math.max(0, t), !video.paused) : (video.currentTime = Math.max(0, t)); };
    if (e.code === 'Space') { e.preventDefault(); video.paused ? video.play() : video.pause(); }
    else if (e.code === 'ArrowRight' && !e.shiftKey) seek(streamed ? 30 : 10);
    else if (e.code === 'ArrowLeft' && !e.shiftKey) seek(streamed ? -30 : -10);
    else if (e.code === 'KeyF') fullscreen();
    else if (e.code === 'KeyM') video.muted = !video.muted;
  };
  document.addEventListener('keydown', onKey);
  onLeave(() => {
    document.removeEventListener('keydown', onKey);
    video.pause(); video.removeAttribute('src'); video.load();   // stops the server-side conversion
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  });
  if (cantPlay) {
    showMsg(v.mode === 'transcode'
      ? "This browser can't play converted videos (WebM VP9). Use Chrome, Edge or Firefox, or Safari on macOS 14 / iOS 17.4 or newer."
      : videoErrorText(v, 0));
    return;
  }
  start(0, true);
}
