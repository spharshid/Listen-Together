/* S1/S2 YouTube sync harness. Throwaway spike code, except that its method becomes
 * Phase 1's sync gate (plan §2 rule 4). Plain ES2017, no build step.
 *
 * Replace DEFAULT_VIDEO_ID with an EMBEDDABLE video at least 35 minutes long,
 * or pass ?v=VIDEO_ID, or type one into the Room box.
 */
'use strict';

const DEFAULT_VIDEO_ID = 'REPLACE_WITH_VIDEO_ID';
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

// Defaults = TDD §3.3, YouTube column (fineRateControl: false).
const DEFAULTS = {
  mode: 'ladder',
  deadbandMs: 150,     // < 150 ms: no correction on YouTube
  hardSeekMs: 800,     // > 800 ms: masked seek at once
  escalateChecks: 3,   // 150–800 ms: defer; seek after 3 consecutive checks
  checkMs: 2000,       // compare every 2 s
  seekLeadMs: 0,       // aim seeks this far ahead to absorb seek latency (tune from "landing error")
  rampMs: 120,         // volume-ramp mask either side of a seek
  rateBandMs: 40,      // ladder+rate only: nudge above this
  rateStep: 0.02,      // ladder+rate only: 1.02× / 0.98×
  settleMs: 3000,      // samples this soon after a seek/room change are not "steady"
  sampleHz: 4,
  clockSamples: 5,     // TDD §3.2: five samples, keep the lowest RTT
  clockEveryMs: 30000, // TDD §3.2: re-estimate every 30 s
  roomPollMs: 1000,
};
const cfg = Object.assign({}, DEFAULTS);

const $ = (id) => document.getElementById(id);
const wallNow = () => performance.timeOrigin + performance.now(); // monotonic: immune to OS clock steps
const sessionId = Math.random().toString(16).slice(2, 8);
const qs = new URLSearchParams(location.search);

// ---------------------------------------------------------------- state
const clock = { offset: 0, rtt: NaN, first: null, ready: false };
let room = null;              // last snapshot from /api/room
let player = null;
let playerReady = false;
let joined = false;
let joinedAtWall = 0;
let seeking = false;
let lastDisturbWall = 0;      // last seek / room change / load, for the settle window
let awaitingFirstPlay = false; // set on join / room change; cleared by the next PLAYING
let escalate = 0;
let requestedRate = 1;
let rateWorks = null;         // null unknown, true/false after a nudge readback
let checkWindow = [];         // errors since the last ladder check
let lastP = null, lastPChangeWall = 0;
const updIntervals = [];      // ms between getCurrentTime() value changes
const steadyErr = [];         // { w, a } abs error of steady samples
const allErr = [];            // abs error of all playing samples
const counts = { hard: 0, escalated: 0, nudges: 0, degraded: 0 };
const seekTimes = [];
const landings = [];
const rows = [];
const CSV_HEADER = ['device', 'session', 'kind', 'wallMs', 'serverNowMs', 'derivedMs', 'playerMs',
  'errorMs', 'playerState', 'playbackRate', 'clockOffsetMs', 'clockRttMs', 'roomVersion',
  'roomStatus', 'videoId', 'mode', 'visibility', 'steady', 'note'];

const serverNow = () => wallNow() + clock.offset;
// TDD §3.1 — the same arithmetic as server.py Room.position_at
const positionAt = (s, t) => (s.status === 'playing' ? s.offsetMs + (t - s.startedAtEpochMs) : s.pausedPositionMs);
const derivedNow = () => positionAt(room, serverNow());
const device = () => ($('device').value || 'device').trim();
const videoValid = (v) => typeof v === 'string' && VIDEO_ID_RE.test(v) && v !== DEFAULT_VIDEO_ID;

// ---------------------------------------------------------------- logging / CSV
function log(msg) {
  const line = new Date().toISOString().slice(11, 23) + '  ' + msg;
  const el = $('log');
  el.textContent = line + '\n' + el.textContent.split('\n').slice(0, 300).join('\n');
}

function event(name, note) {
  log(name + (note ? ' — ' + note : ''));
  rows.push(row('event', NaN, NaN, NaN, false, name + (note ? ': ' + note : '')));
}

function row(kind, derived, playerMs, err, steady, note) {
  let st = -2, rate = NaN;
  try { st = player.getPlayerState(); rate = player.getPlaybackRate(); } catch (e) { /* not ready */ }
  return [device(), sessionId, kind, wallNow().toFixed(1), serverNow().toFixed(1), fmt(derived),
    fmt(playerMs), fmt(err), st, rate, clock.offset.toFixed(2), fmt(clock.rtt), room ? room.version : '',
    room ? room.status : '', room ? room.videoId : '', cfg.mode, document.visibilityState,
    steady ? 1 : 0, note || ''];
}

const fmt = (x) => (Number.isFinite(x) ? x.toFixed(1) : '');

function toCSV() {
  const esc = (v) => {
    const s = String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return [CSV_HEADER].concat(rows).map((r) => r.map(esc).join(',')).join('\n') + '\n';
}

function download() {
  const blob = new Blob([toCSV()], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 's1s2-' + device().replace(/[^A-Za-z0-9_-]+/g, '_') + '-' + sessionId + '.csv';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

async function upload(quiet) {
  if (!rows.length) { if (!quiet) log('nothing to upload yet'); return; }
  try {
    const r = await fetch('/api/upload?session=' + sessionId + '&device=' + encodeURIComponent(device()),
      { method: 'POST', headers: { 'Content-Type': 'text/csv' }, body: toCSV() });
    const j = await r.json();
    if (!quiet) log('uploaded → ' + j.saved + ' (' + j.bytes + ' bytes)');
  } catch (e) {
    log('upload failed: ' + e);
  }
}

// ---------------------------------------------------------------- statistics
function percentile(sorted, p) {
  if (!sorted.length) return NaN;
  const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}
const median = (arr) => percentile(arr.slice().sort((a, b) => a - b), 0.5);
const ms = (x) => (Number.isFinite(x) ? Math.round(x) + ' ms' : '–');
const triple = (arr) => {
  const s = arr.slice().sort((a, b) => a - b);
  return [0.5, 0.95, 0.99].map((p) => (Number.isFinite(percentile(s, p)) ? Math.round(percentile(s, p)) : '–')).join(' / ');
};

function renderStats() {
  $('s-pct').textContent = triple(steadyErr.map((x) => x.a));
  $('s-pct-all').textContent = triple(allErr);
  const cut = wallNow() - 60000;
  const recent = steadyErr.filter((x) => x.w >= cut).map((x) => x.a).sort((a, b) => a - b);
  $('s-p95-60').textContent = ms(percentile(recent, 0.95));
  $('s-n').textContent = steadyErr.length + ' / ' + allErr.length;
  $('s-clock').textContent = clock.ready ? clock.offset.toFixed(1) + ' / ' + clock.rtt.toFixed(1) : '–';
  $('s-clock-drift').textContent = clock.first === null ? '–' : (clock.offset - clock.first).toFixed(1) + ' ms';
  $('s-seeks').textContent = counts.hard + ' / ' + counts.escalated + ' · ' + counts.degraded +
    (counts.nudges ? ' · nudges ' + counts.nudges : '');
  $('s-landing').textContent = landings.length ? ms(landings.reduce((a, b) => a + b, 0) / landings.length) +
    ' (n=' + landings.length + ')' : '–';
  $('s-upd').textContent = ms(median(updIntervals));
  let st = '–';
  try { st = stateName(player.getPlayerState()) + ' · ' + player.getPlaybackRate() + '×'; } catch (e) { /* */ }
  $('s-state').textContent = st;
  $('s-room').textContent = room ? room.status + ' v' + room.version + ' @ ' + (derivedNow() / 1000).toFixed(1) + ' s' : '–';
  if (joined) {
    const sec = Math.floor((wallNow() - joinedAtWall) / 1000);
    $('elapsed').textContent = 'joined ' + Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0') +
      ' (target 30:00) · session ' + sessionId;
  }
}

function stateName(s) {
  return ({ '-1': 'unstarted', 0: 'ended', 1: 'playing', 2: 'paused', 3: 'buffering', 5: 'cued' })[s] || String(s);
}

// ---------------------------------------------------------------- clock (TDD §3.2)
async function clockSample() {
  const w0 = wallNow();
  const r = await fetch('/api/time?t0=' + w0.toFixed(1), { cache: 'no-store' });
  const j = await r.json();
  const w1 = wallNow();
  const rtt = w1 - w0;
  return { rtt, offset: j.tServer - (w0 + rtt / 2) };
}

async function estimateClock(reason) {
  try {
    await clockSample(); // warm the keep-alive connection; discarded
    let best = null;
    const all = [];
    for (let i = 0; i < cfg.clockSamples; i++) {
      const s = await clockSample();
      all.push(s);
      if (!best || s.rtt < best.rtt) best = s;
    }
    const prev = clock.ready ? clock.offset : null;
    clock.offset = best.offset;
    clock.rtt = best.rtt;
    clock.ready = true;
    if (clock.first === null) clock.first = best.offset;
    event('clock', reason + ': offset ' + best.offset.toFixed(1) + ' ms, min RTT ' + best.rtt.toFixed(1) +
      ' ms, RTTs [' + all.map((s) => s.rtt.toFixed(0)).join(',') + ']' +
      (prev === null ? '' : ', Δ ' + (best.offset - prev).toFixed(1) + ' ms'));
  } catch (e) {
    log('clock estimate failed: ' + e);
  }
}

// ---------------------------------------------------------------- room
async function pollRoom() {
  try {
    const r = await fetch('/api/room', { cache: 'no-store' });
    applyRoom(await r.json(), 'poll');
  } catch (e) {
    log('room poll failed: ' + e);
  }
}

async function roomAction(body) {
  try {
    const r = await fetch('/api/room', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    if (j.error) { log('room action failed: ' + j.error); return; }
    applyRoom(j, 'local ' + body.action);
  } catch (e) {
    log('room action failed: ' + e);
  }
}

function applyRoom(next, via) {
  if (room && next.version === room.version) return;
  const prev = room;
  room = next;
  $('banner-video').classList.toggle('hidden', videoValid(room.videoId));
  if (!$('video').value && videoValid(room.videoId)) $('video').value = room.videoId;
  if (!prev) { maybeCreatePlayer(); return; }
  event('room', via + ' → v' + room.version + ' ' + room.status + ' ' + room.videoId + ' @ ' + (derivedNow() / 1000).toFixed(2) + ' s');
  lastDisturbWall = wallNow();
  awaitingFirstPlay = room.status === 'playing';
  escalate = 0;
  checkWindow = [];
  if (!playerReady || !videoValid(room.videoId)) return;
  const pos = Math.max(0, derivedNow()) / 1000;
  if (room.videoId !== prev.videoId) {
    if (joined && room.status === 'playing') player.loadVideoById({ videoId: room.videoId, startSeconds: pos });
    else player.cueVideoById({ videoId: room.videoId, startSeconds: pos });
    return;
  }
  if (!joined) return;
  if (room.status === 'paused') {
    restoreRate();
    player.pauseVideo();
    player.seekTo(pos, true);
  } else {
    player.seekTo(pos, true);
    player.playVideo();
  }
}

// ---------------------------------------------------------------- player
window.onYouTubeIframeAPIReady = function () { maybeCreatePlayer(); };

function maybeCreatePlayer() {
  if (player || !room || !(window.YT && window.YT.Player)) return;
  const opts = {
    width: 356, height: 200, // embed terms: visible, at least 200×200 (TDD §4.2)
    playerVars: { playsinline: 1, rel: 0, enablejsapi: 1, origin: location.origin },
    events: {
      onReady: () => {
        playerReady = true;
        let rates = '?';
        try { rates = player.getAvailablePlaybackRates().join(', '); } catch (e) { /* */ }
        event('player-ready', 'available rates [' + rates + ']');
      },
      onStateChange: (e) => {
        event('state', stateName(e.data));
        if (e.data === 1 && !joined && room && room.status === 'playing') markJoined('playback started inside the player');
        if (e.data === 1 && awaitingFirstPlay) {
          // First playback after join / room change: start the settle window now and
          // align at once instead of waiting for the next 2 s check.
          awaitingFirstPlay = false;
          lastDisturbWall = wallNow();
          checkWindow = [];
          setTimeout(() => ladderCheck(true), 500);
        }
        if (e.data === 1) $('banner-tap').classList.add('hidden');
      },
      onPlaybackRateChange: (e) => event('rate-change', 'player reports ' + e.data),
      onError: (e) => event('player-error', ({ 2: 'invalid id', 5: 'HTML5 error', 100: 'not found / removed',
        101: 'embedding disabled', 150: 'embedding disabled', 153: 'missing referrer / player config' })[e.data] + ' (' + e.data + ')'),
    },
  };
  if (videoValid(room.videoId)) {
    opts.videoId = room.videoId;
  }
  player = new YT.Player('player', opts);
}

function markJoined(how) {
  if (joined) return;
  joined = true;
  joinedAtWall = wallNow();
  lastDisturbWall = joinedAtWall;
  awaitingFirstPlay = true;
  event('join', how + '; ua=' + navigator.userAgent + '; cfg=' + JSON.stringify(cfg));
}

// Must run synchronously inside the click handler: any await before playVideo()
// drops the gesture (TDD §4.2).
function join() {
  if (!playerReady) { log('player not ready yet'); return; }
  if (!videoValid(room.videoId)) { log('load a valid video first'); return; }
  markJoined('join button');
  if (room.status === 'playing') {
    player.seekTo(Math.max(0, derivedNow()) / 1000, true);
    player.playVideo();
    // Buffering means a slow load, not a blocked gesture; only unstarted/cued/paused count.
    const checkGesture = (tries) => {
      const st = player.getPlayerState();
      if (st === 1) return;
      if (st === 3 && tries > 0) { setTimeout(() => checkGesture(tries - 1), 2000); return; }
      $('banner-tap').classList.remove('hidden');
      event('gesture-failed', 'state ' + stateName(st) + ' after playVideo() in the click handler');
    };
    setTimeout(() => checkGesture(4), 3000);
  } else {
    player.seekTo(room.pausedPositionMs / 1000, true);
  }
}

// ---------------------------------------------------------------- sampling
function sample() {
  if (!joined || !playerReady || !room || !clock.ready) return;
  let st, p, vid = room.videoId;
  try {
    st = player.getPlayerState();
    p = player.getCurrentTime() * 1000;
    const vd = player.getVideoData && player.getVideoData();
    if (vd && vd.video_id) vid = vd.video_id;
  } catch (e) { return; }
  const w = wallNow();
  if (p !== lastP) {
    if (lastP !== null && st === 1) {
      updIntervals.push(w - lastPChangeWall);
      if (updIntervals.length > 400) updIntervals.shift();
    }
    lastP = p;
    lastPChangeWall = w;
  }
  const d = derivedNow();
  const e = d - p;
  const playing = st === 1 && room.status === 'playing' && vid === room.videoId && d >= 0;
  const steady = playing && !seeking && w - lastDisturbWall >= cfg.settleMs;
  rows.push(row('sample', d, p, e, steady, ''));
  $('s-err').textContent = playing ? ms(e) : '–';
  if (!playing) return;
  allErr.push(Math.abs(e));
  if (steady) steadyErr.push({ w, a: Math.abs(e) });
  if (!seeking) checkWindow.push(e);
  for (const L of pendingLandings) {
    const age = w - L.at;
    if (age >= 1000 && age <= 2500) L.errs.push(e);
  }
}

// ---------------------------------------------------------------- drift ladder (TDD §3.3)
const pendingLandings = [];

function ladderCheck(force) {
  if (!joined || !playerReady || !room || seeking || cfg.mode === 'off' && !force) return;
  if (room.status !== 'playing') { restoreRate(); return; } // rule 2: no corrections while paused
  let st;
  try { st = player.getPlayerState(); } catch (e) { return; }
  if (st !== 1) return;
  let e;
  if (force) {
    e = derivedNow() - player.getCurrentTime() * 1000;
  } else {
    if (!checkWindow.length) return;
    e = median(checkWindow); // median of ~8 samples resists getCurrentTime() staleness
  }
  checkWindow = [];
  const a = Math.abs(e);
  if (a > cfg.hardSeekMs || (force && a >= cfg.deadbandMs)) { escalate = 0; maskedSeek('hard', e); return; }
  if (cfg.mode === 'off') return;
  if (cfg.mode === 'ladder+rate' && a >= cfg.rateBandMs && rateWorks !== false) { escalate = 0; nudge(e); return; }
  restoreRate();
  if (a >= cfg.deadbandMs) {
    escalate++;
    if (escalate >= cfg.escalateChecks) { escalate = 0; maskedSeek('escalated', e); }
    else event('defer', 'error ' + Math.round(e) + ' ms, check ' + escalate + '/' + cfg.escalateChecks);
  } else {
    escalate = 0;
  }
}

function nudge(e) {
  const want = +(1 + Math.sign(e) * cfg.rateStep).toFixed(3); // behind (e > 0) → speed up
  if (want === requestedRate) return;
  requestedRate = want;
  counts.nudges++;
  player.setPlaybackRate(want);
  event('nudge', 'error ' + Math.round(e) + ' ms → request ' + want + '×');
  setTimeout(() => {
    let got = NaN;
    try { got = player.getPlaybackRate(); } catch (x) { /* */ }
    if (Math.abs(got - want) > 1e-3) {
      rateWorks = false;
      requestedRate = 1;
      event('rate-snapped', 'requested ' + want + '×, player reports ' + got + '× — fine rate unavailable, falling back to ladder');
    } else {
      rateWorks = true;
    }
  }, 600);
}

function restoreRate() {
  if (requestedRate === 1) return;
  requestedRate = 1;
  try { player.setPlaybackRate(1); } catch (e) { /* */ }
}

function rampVolume(from, to, durMs) {
  return new Promise((resolve) => {
    const steps = Math.max(1, Math.round(durMs / 20));
    let i = 0;
    const t = setInterval(() => {
      i++;
      try { player.setVolume(Math.round(from + (to - from) * (i / steps))); } catch (e) { /* */ }
      if (i >= steps) { clearInterval(t); resolve(); }
    }, durMs / steps);
  });
}

async function maskedSeek(kind, e) {
  seeking = true;
  counts[kind]++;
  const now = wallNow();
  seekTimes.push(now);
  while (seekTimes.length && now - seekTimes[0] > 60000) seekTimes.shift();
  if (seekTimes.length >= 3) {
    counts.degraded++;
    event('sync:degraded', seekTimes.length + ' seeks in the last 60 s');
  }
  restoreRate();
  let vol = 100;
  try { vol = player.getVolume(); } catch (x) { /* */ }
  await rampVolume(vol, 0, cfg.rampMs);
  const target = Math.max(0, derivedNow() + cfg.seekLeadMs);
  player.seekTo(target / 1000, true);
  lastDisturbWall = wallNow();
  event('seek-' + kind, 'error ' + Math.round(e) + ' ms → seek to ' + (target / 1000).toFixed(3) + ' s');
  const L = { at: wallNow(), errs: [] };
  pendingLandings.push(L);
  setTimeout(() => {
    pendingLandings.splice(pendingLandings.indexOf(L), 1);
    if (L.errs.length) {
      const m = median(L.errs);
      landings.push(m);
      event('seek-landing', 'median error 1.0-2.5 s after seek: ' + Math.round(m) + ' ms (n=' + L.errs.length + ')');
    }
  }, 2600);
  const t0 = wallNow();
  while (wallNow() - t0 < 1500) {
    await new Promise((r) => setTimeout(r, 50));
    let st = -1;
    try { st = player.getPlayerState(); } catch (x) { /* */ }
    if (st === 1) break;
  }
  await rampVolume(0, vol, cfg.rampMs);
  checkWindow = [];
  seeking = false;
}

function probeRates() {
  if (!playerReady) return;
  let avail = '?';
  try { avail = player.getAvailablePlaybackRates().join(', '); } catch (e) { /* */ }
  const before = player.getPlaybackRate();
  const tries = [1.02, 1.05, 0.98, 0.95];
  let i = 0;
  const next = () => {
    if (i >= tries.length) { player.setPlaybackRate(before); requestedRate = before; return; }
    const want = tries[i++];
    player.setPlaybackRate(want);
    setTimeout(() => {
      event('rate-probe', 'available [' + avail + '], requested ' + want + '× → player reports ' + player.getPlaybackRate() + '×');
      next();
    }, 700);
  };
  next();
}

function resetStats() {
  steadyErr.length = 0; allErr.length = 0; updIntervals.length = 0; landings.length = 0;
  counts.hard = counts.escalated = counts.nudges = counts.degraded = 0;
  event('reset-stats', 'live statistics cleared (CSV rows kept)');
}

// ---------------------------------------------------------------- wiring
function bindConfig() {
  for (const k of Object.keys(DEFAULTS)) {
    const el = $(k);
    if (!el) continue;
    el.value = cfg[k];
    el.addEventListener('change', () => {
      cfg[k] = el.type === 'number' ? Number(el.value) : el.value;
      event('config', k + ' = ' + cfg[k]);
      restartTimers();
    });
  }
}

let timers = [];
function restartTimers() {
  timers.forEach(clearInterval);
  timers = [
    setInterval(sample, 1000 / Math.max(1, cfg.sampleHz)),
    setInterval(() => ladderCheck(false), cfg.checkMs),
    setInterval(renderStats, 1000),
    setInterval(pollRoom, cfg.roomPollMs),
    setInterval(() => estimateClock('periodic'), cfg.clockEveryMs),
    setInterval(() => { if ($('autoupload').checked && joined) upload(true); }, 60000),
  ];
}

function guessDevice() {
  const ua = navigator.userAgent;
  if (/iPhone|iPad/.test(ua)) return 'iphone';
  if (/Android/.test(ua)) return 'android';
  return 'desktop';
}

async function main() {
  $('device').value = localStorage.getItem('s12-device') || guessDevice();
  $('device').addEventListener('change', () => localStorage.setItem('s12-device', device()));
  const qv = qs.get('v');
  $('video').value = videoValid(qv) ? qv : (videoValid(DEFAULT_VIDEO_ID) ? DEFAULT_VIDEO_ID : '');
  bindConfig();
  $('join').onclick = join;
  $('download').onclick = download;
  $('upload').onclick = () => upload(false);
  $('reset').onclick = resetStats;
  $('probe').onclick = probeRates;
  $('load').onclick = () => {
    const v = $('video').value.trim();
    if (!videoValid(v)) { log('not a video id: ' + v); return; }
    roomAction({ action: 'load', videoId: v, positionMs: 0 });
  };
  $('pause').onclick = () => roomAction({ action: 'pause' });
  $('play').onclick = () => roomAction({ action: 'play' });
  $('back10').onclick = () => roomAction({ action: 'seek', positionMs: Math.max(0, derivedNow() - 10000) });
  $('fwd30').onclick = () => roomAction({ action: 'seek', positionMs: derivedNow() + 30000 });
  document.addEventListener('visibilitychange', () => event('visibility', document.visibilityState));
  window.addEventListener('pagehide', () => { if (joined && $('autoupload').checked) upload(true); });
  await estimateClock('initial');
  await pollRoom();
  restartTimers();
}

main();
