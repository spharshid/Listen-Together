/* S6 iOS background behaviour spike. Throwaway; produces NFR-15.8 disclosure copy. */
'use strict';

const DEFAULT_VIDEO_ID = 'REPLACE_WITH_VIDEO_ID'; // any embeddable video, a few minutes long
const TONE_SECS = 300; // longer than any away-test, so a missed loop wrap cannot fake the verdict
const LOG_KEY = 's6-log';
const MATRIX_KEY = 's6-matrix';
const SOURCES = { youtube: 'YouTube IFrame', audio: 'Library · <audio>', webaudio: 'Library · <audio> → Web Audio' };
const ACTIONS = ['Screen lock (side button), wait 30 s, unlock', 'Tab switch (open another tab, 30 s, return)',
  'App switch (home / swipe to another app, 30 s, return)', 'Incoming call (ring, decline) / FaceTime audio',
  'Control Centre open, then close', 'Control Centre / lock-screen play-pause buttons'];
const OUTCOMES = ['—', 'keeps playing', 'pauses; resumes by itself on return', 'pauses; resumes on tap in page',
  'pauses; needs player tap (YouTube)', 'stops; context interrupted / suspended', 'page reloaded', 'other (see notes)'];

const $ = (id) => document.getElementById(id);
let ytPlayer = null, ytReady = false;
let audioEl = null, ctx = null, toneUrl = null;
let current = null;            // 'youtube' | 'audio' | 'webaudio'
let hiddenSnap = null;         // { wall, pos } at the last hidden
let lastBeat = performance.now();

// ---------------------------------------------------------------- persistent log
function loadLog() { try { return JSON.parse(localStorage.getItem(LOG_KEY) || '[]'); } catch (e) { return []; } }
function log(kind, detail) {
  const entries = loadLog();
  const d = new Date();
  entries.push({ t: d.toISOString(), p: Math.round(performance.now()), kind, detail: detail || '', src: current || '-' });
  if (entries.length > 3000) entries.splice(0, entries.length - 3000);
  localStorage.setItem(LOG_KEY, JSON.stringify(entries));
  renderLog(entries);
}
function fmtEntry(e) { return e.t.slice(11, 23) + '  [' + e.src + '] ' + e.kind + (e.detail ? ' — ' + e.detail : ''); }
function renderLog(entries) { $('log').textContent = (entries || loadLog()).slice(-200).reverse().map(fmtEntry).join('\n'); }
function logText() {
  return 'UA: ' + navigator.userAgent + '\n' + loadLog().map(fmtEntry).join('\n') + '\n';
}

// ---------------------------------------------------------------- generated library stand-in
function makeToneWav() {
  const sr = 11025, secs = TONE_SECS, n = sr * secs; // ~6.6 MB, generated once
  const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const t = i / sr, inSec = t % 1, sec = Math.floor(t);
    let s = 0.12 * Math.sin(2 * Math.PI * 220 * t);                         // soft bed
    if (inSec < 0.06) {                                                     // tick each second
      const f = sec % 10 === 0 ? 1760 : 880;
      s += 0.35 * Math.sin(2 * Math.PI * f * t) * (1 - inSec / 0.06);
    }
    v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 32767, true);
  }
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

function wireMediaEvents(el) {
  ['play', 'playing', 'pause', 'waiting', 'stalled', 'suspend', 'ended', 'error', 'emptied', 'abort'].forEach((ev) =>
    el.addEventListener(ev, () => log('audio:' + ev, 't=' + el.currentTime.toFixed(2) + (el.error ? ' err ' + el.error.code : ''))));
}

// ---------------------------------------------------------------- media session (lock screen / Control Centre)
function setupMediaSession(title) {
  if (!('mediaSession' in navigator)) { log('mediaSession', 'not available'); return; }
  try {
    navigator.mediaSession.metadata = new MediaMetadata({ title, artist: 'Listen Together · S6', album: 'Spike' });
  } catch (e) { log('mediaSession', 'metadata failed: ' + e); }
  for (const a of ['play', 'pause', 'stop', 'seekbackward', 'seekforward', 'previoustrack', 'nexttrack']) {
    try {
      navigator.mediaSession.setActionHandler(a, () => {
        log('mediaSession:' + a);
        if (a === 'play') resumeCurrent();
        if (a === 'pause' || a === 'stop') pauseCurrent();
      });
    } catch (e) { /* unsupported action */ }
  }
}

// ---------------------------------------------------------------- sources
function position() {
  if (current === 'youtube' && ytReady) { try { return ytPlayer.getCurrentTime(); } catch (e) { return NaN; } }
  if ((current === 'audio' || current === 'webaudio') && audioEl) return audioEl.currentTime + loops * TONE_SECS;
  return NaN;
}
let loops = 0, lastAudioT = 0;

// Synchronous up to play(): the gesture must not be lost.
function start() {
  stopAll(true);
  current = document.querySelector('input[name=src]:checked').value;
  if (current === 'youtube') {
    const v = $('video').value.trim();
    if (!ytReady) { log('error', 'YouTube player not ready'); return; }
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(v) || v === DEFAULT_VIDEO_ID) { log('error', 'set an embeddable video ID'); return; }
    ytPlayer.loadVideoById(v);
    ytPlayer.playVideo();
    setupMediaSession('YouTube ' + v);
  } else {
    if (!toneUrl) toneUrl = makeToneWav();
    audioEl = new Audio();
    audioEl.src = toneUrl;
    audioEl.loop = true;
    audioEl.setAttribute('playsinline', '');
    wireMediaEvents(audioEl);
    loops = 0; lastAudioT = 0;
    if (current === 'webaudio') {
      const C = window.AudioContext || window.webkitAudioContext;
      ctx = new C();
      ctx.onstatechange = () => log('audioctx:state', ctx.state);
      const node = ctx.createMediaElementSource(audioEl);
      const g = ctx.createGain(); g.gain.value = 0.9;
      node.connect(g); g.connect(ctx.destination);
      ctx.resume();
      log('audioctx:created', 'state ' + ctx.state + ', sampleRate ' + ctx.sampleRate);
    }
    const p = audioEl.play();
    if (p && p.catch) p.catch((e) => log('audio:play-rejected', String(e)));
    setupMediaSession('Library stand-in tone');
  }
  log('start', SOURCES[current]);
}

function pauseCurrent() {
  if (current === 'youtube' && ytReady) ytPlayer.pauseVideo();
  else if (audioEl) audioEl.pause();
}

function resumeCurrent() {
  if (current === 'youtube' && ytReady) ytPlayer.playVideo();
  else if (audioEl) {
    if (ctx && ctx.state !== 'running') ctx.resume().then(() => log('audioctx:resumed', ctx.state), (e) => log('audioctx:resume-failed', String(e)));
    const p = audioEl.play();
    if (p && p.catch) p.catch((e) => log('audio:play-rejected', String(e)));
  }
}

function stopAll(quiet) {
  if (ytReady) { try { ytPlayer.stopVideo(); } catch (e) { /* */ } }
  if (audioEl) { audioEl.pause(); audioEl.removeAttribute('src'); audioEl.load(); audioEl = null; }
  if (ctx) { ctx.close(); ctx = null; }
  if (!quiet && current) log('stop', SOURCES[current]);
  current = null;
}

window.onYouTubeIframeAPIReady = function () {
  ytPlayer = new YT.Player('player', {
    width: 300, height: 200,
    playerVars: { playsinline: 1, rel: 0, enablejsapi: 1, origin: location.origin },
    events: {
      onReady: () => { ytReady = true; log('youtube:ready'); },
      onStateChange: (e) => log('youtube:state', ({ '-1': 'unstarted', 0: 'ended', 1: 'playing', 2: 'paused', 3: 'buffering', 5: 'cued' })[e.data] + ' t=' + (ytPlayer.getCurrentTime() || 0).toFixed(2)),
      onError: (e) => log('youtube:error', String(e.data)),
    },
  });
};

// ---------------------------------------------------------------- page lifecycle
function lifecycle() {
  document.addEventListener('visibilitychange', () => {
    const vis = document.visibilityState;
    const pos = position();
    if (vis === 'hidden') {
      hiddenSnap = { wall: Date.now(), pos };
      log('visibilitychange', 'hidden · pos ' + fmtPos(pos) + ' · ctx ' + (ctx ? ctx.state : '-'));
    } else {
      let verdict = '';
      if (hiddenSnap && Number.isFinite(pos) && Number.isFinite(hiddenSnap.pos)) {
        const wall = (Date.now() - hiddenSnap.wall) / 1000, moved = pos - hiddenSnap.pos;
        const ratio = wall > 0 ? moved / wall : 0;
        verdict = ' · away ' + wall.toFixed(1) + ' s, media advanced ' + moved.toFixed(1) + ' s → ' +
          (ratio > 0.9 ? 'KEPT PLAYING' : ratio < 0.1 ? 'PAUSED while away' : 'PARTLY played (' + Math.round(ratio * 100) + ' %)');
      }
      log('visibilitychange', 'visible · pos ' + fmtPos(pos) + ' · ctx ' + (ctx ? ctx.state : '-') + verdict);
    }
  });
  window.addEventListener('pagehide', (e) => log('pagehide', 'persisted=' + e.persisted));
  window.addEventListener('pageshow', (e) => log('pageshow', 'persisted=' + e.persisted));
  document.addEventListener('freeze', () => log('freeze'));
  document.addEventListener('resume', () => log('resume'));
  window.addEventListener('focus', () => log('focus'));
  window.addEventListener('blur', () => log('blur'));
  window.addEventListener('online', () => log('online'));
  window.addEventListener('offline', () => log('offline'));
  // Timer-gap detector: a gap means JS was suspended.
  setInterval(() => {
    const now = performance.now(), gap = now - lastBeat;
    if (gap > 2500) log('timer-gap', 'JS did not run for ' + (gap / 1000).toFixed(1) + ' s');
    lastBeat = now;
    if (audioEl) { if (audioEl.currentTime + 0.5 < lastAudioT) loops++; lastAudioT = audioEl.currentTime; }
    $('now').textContent = current ? SOURCES[current] + ' · pos ' + fmtPos(position()) + (ctx ? ' · ctx ' + ctx.state : '') : 'idle';
  }, 1000);
}
const fmtPos = (p) => (Number.isFinite(p) ? p.toFixed(1) + ' s' : '–');

// ---------------------------------------------------------------- matrix
function loadMatrix() { try { return JSON.parse(localStorage.getItem(MATRIX_KEY) || '{}'); } catch (e) { return {}; } }
function saveMatrix(m) { localStorage.setItem(MATRIX_KEY, JSON.stringify(m)); }

function renderMatrix() {
  const m = loadMatrix();
  let html = '<table><tr><th>Action</th>' + Object.values(SOURCES).map((s) => '<th>' + s.replace('<', '&lt;').replace('>', '&gt;') + '</th>').join('') + '</tr>';
  ACTIONS.forEach((a, ai) => {
    html += '<tr><td>' + a + '</td>';
    Object.keys(SOURCES).forEach((s) => {
      const key = ai + ':' + s, cell = m[key] || { o: 0, n: '' };
      html += '<td><select data-k="' + key + '">' + OUTCOMES.map((o, oi) => '<option value="' + oi + '"' + (oi === cell.o ? ' selected' : '') + '>' + o + '</option>').join('') +
        '</select><input data-n="' + key + '" placeholder="notes" value="' + (cell.n || '').replace(/"/g, '&quot;') + '"></td>';
    });
    html += '</tr>';
  });
  $('matrix').innerHTML = html + '</table>';
  $('matrix').querySelectorAll('select').forEach((el) => el.addEventListener('change', () => {
    const m2 = loadMatrix(), k = el.dataset.k; m2[k] = m2[k] || { o: 0, n: '' }; m2[k].o = Number(el.value); saveMatrix(m2);
  }));
  $('matrix').querySelectorAll('input').forEach((el) => el.addEventListener('change', () => {
    const m2 = loadMatrix(), k = el.dataset.n; m2[k] = m2[k] || { o: 0, n: '' }; m2[k].n = el.value; saveMatrix(m2);
  }));
}

function matrixMarkdown() {
  const m = loadMatrix();
  const cols = Object.values(SOURCES);
  let md = '**' + ($('browser').value || 'browser') + '** — ' + navigator.userAgent + '\n\n| Action | ' + cols.join(' | ') + ' |\n|---|' + cols.map(() => '---').join('|') + '|\n';
  ACTIONS.forEach((a, ai) => {
    md += '| ' + a + ' | ' + Object.keys(SOURCES).map((s) => {
      const c = m[ai + ':' + s] || { o: 0, n: '' };
      return OUTCOMES[c.o] + (c.n ? ' (' + c.n + ')' : '');
    }).join(' | ') + ' |\n';
  });
  return md;
}

function copy(text) {
  if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(() => alert('Copied'), () => prompt('Copy:', text));
  else prompt('Copy:', text);
}

function guessBrowser() {
  const ua = navigator.userAgent;
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : 'desktop';
  const br = /CriOS/.test(ua) ? 'Chrome' : /FxiOS/.test(ua) ? 'Firefox' : /EdgiOS|Edg\//.test(ua) ? 'Edge' : /Chrome/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'browser';
  const v = (ua.match(/OS (\d+[_\d]*) like Mac/) || [])[1];
  return br + ' / ' + os + (v ? ' ' + v.replace(/_/g, '.') : '');
}

(function main() {
  const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
  log('page-load', 'navigation type ' + (nav ? nav.type : 'unknown') + ' · secure context ' + window.isSecureContext);
  $('video').value = new URLSearchParams(location.search).get('v') || DEFAULT_VIDEO_ID;
  $('browser').value = localStorage.getItem('s6-browser') || guessBrowser();
  $('browser').addEventListener('change', () => localStorage.setItem('s6-browser', $('browser').value));
  $('start').onclick = start;
  $('stop').onclick = () => stopAll(false);
  $('mark').onclick = () => { const t = prompt('Marker text (e.g. "locking screen now")'); if (t) log('MARK', t); };
  $('copylog').onclick = () => copy(logText());
  $('dllog').onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([logText()], { type: 'text/plain' }));
    a.download = 's6-log-' + Date.now() + '.txt';
    document.body.appendChild(a); a.click(); a.remove();
  };
  $('clearlog').onclick = () => { if (confirm('Clear the log?')) { localStorage.removeItem(LOG_KEY); renderLog([]); } };
  $('copymd').onclick = () => copy(matrixMarkdown());
  lifecycle();
  renderMatrix();
  renderLog();
})();
