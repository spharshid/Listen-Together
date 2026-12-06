/* S3 dual IFrame memory spike. Throwaway; answers "build or decline FR-8.10 on YouTube". */
'use strict';

// Replace with embeddable videos at least a minute long, or pass ?v=id1,id2,id3
const DEFAULT_VIDEOS = ['REPLACE_VIDEO_ID_1', 'REPLACE_VIDEO_ID_2', 'REPLACE_VIDEO_ID_3'];
const ID_RE = /^[A-Za-z0-9_-]{6,20}$/;
const RUN_KEY = 's3-run';        // sessionStorage: survives a WebKit/Chrome content-process reload
const RELOADS_KEY = 's3-reloads'; // localStorage: cumulative

const $ = (id) => document.getElementById(id);
const P = { A: null, B: null };
const ready = { A: false, B: false };
const counts = { cycles: 0, fades: 0, startFail: 0, errors: 0, bufEvents: 0, bufMs: 0 };
const bufStart = { A: 0, B: 0 };
let running = false, startedAt = 0, active = 'A', videoIdx = 0, loopTimer = null, beatTimer = null, fading = false;

function log(msg) {
  const line = new Date().toISOString().slice(11, 19) + '  ' + msg;
  const el = $('log');
  el.textContent = line + '\n' + el.textContent.split('\n').slice(0, 400).join('\n');
}

const videos = () => $('videos').value.split(',').map((s) => s.trim()).filter((s) => ID_RE.test(s) && !/^REPLACE/.test(s));
const other = (k) => (k === 'A' ? 'B' : 'A');
const nextVideo = () => { const v = videos(); videoIdx = (videoIdx + 1) % v.length; return v[videoIdx]; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stateName = (s) => ({ '-1': 'unstarted', 0: 'ended', 1: 'playing', 2: 'paused', 3: 'buffering', 5: 'cued' })[s] || String(s);

function makePlayer(key) {
  P[key] = new YT.Player('player' + key, {
    width: 240, height: 200, // embed terms: ≥ 200×200, visible
    playerVars: { playsinline: 1, rel: 0, enablejsapi: 1, origin: location.origin },
    events: {
      onReady: () => { ready[key] = true; log(key + ' ready'); },
      onStateChange: (e) => {
        if (e.data === 3) { counts.bufEvents++; bufStart[key] = Date.now(); }
        else if (bufStart[key]) { counts.bufMs += Date.now() - bufStart[key]; bufStart[key] = 0; }
        if (e.data === 0 && running && key === active && !fading) { log(key + ' ended early — cutting to next'); cycle(); }
      },
      onError: (e) => { counts.errors++; log(key + ' error ' + e.data + (e.data === 101 || e.data === 150 ? ' (embedding disabled)' : '')); },
    },
  });
}

window.onYouTubeIframeAPIReady = function () {
  makePlayer('A');
  makePlayer('B');
};

function waitPlaying(key, ms) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      let st = -9;
      try { st = P[key].getPlayerState(); } catch (e) { /* */ }
      if (st === 1) { clearInterval(iv); resolve(true); }
      else if (Date.now() - t0 > ms) { clearInterval(iv); resolve(false); }
    }, 100);
  });
}

// Must stay synchronous up to the playVideo() calls: the gesture is lost at the first await.
function start() {
  const v = videos();
  if (!ready.A || !ready.B) { log('players not ready yet'); return; }
  if (v.length < 2) { log('need at least two valid video IDs'); return; }
  const mode = $('mode').value;
  running = true; startedAt = Date.now(); active = 'A'; videoIdx = 0;
  Object.keys(counts).forEach((k) => { counts[k] = 0; });
  P.A.loadVideoById(v[0]);
  P.A.unMute(); P.A.setVolume(100); P.A.playVideo();
  if (mode === 'dual') {
    videoIdx = 1;
    P.B.mute(); P.B.setVolume(0);
    if ($('prime').checked) {
      P.B.loadVideoById(v[1]); P.B.playVideo(); // muted play inside the gesture
      setTimeout(() => { P.B.pauseVideo(); P.B.seekTo(0, true); log('B primed (muted play then pause)'); }, 1500);
    } else {
      P.B.cueVideoById(v[1]);
    }
  } else {
    P.B.stopVideo();
  }
  saveRun();
  log('start: mode ' + mode + ', ' + v.length + ' videos, track ' + $('cycleSec').value + ' s, fade ' + $('fadeSec').value + ' s');
  scheduleNext();
  beatTimer = setInterval(saveRun, 5000);
}

function stop() {
  running = false;
  clearTimeout(loopTimer); clearInterval(beatTimer);
  try { P.A.pauseVideo(); P.B.pauseVideo(); } catch (e) { /* */ }
  sessionStorage.removeItem(RUN_KEY);
  log('stopped after ' + counts.cycles + ' cycles');
}

function scheduleNext() {
  clearTimeout(loopTimer);
  loopTimer = setTimeout(cycle, Number($('cycleSec').value) * 1000);
}

async function cycle() {
  if (!running || fading) return;
  if ($('mode').value === 'single') {
    P.A.loadVideoById(nextVideo()); // hard cut, one player
    counts.cycles++;
    log('cut → ' + videos()[videoIdx]);
    snapshot();
    scheduleNext();
    return;
  }
  fading = true;
  const from = P[active], toKey = other(active), to = P[toKey];
  to.setVolume(0); to.unMute(); to.playVideo();
  const ok = await waitPlaying(toKey, 6000);
  if (!ok) {
    counts.startFail++;
    log(toKey + ' did not start outside a gesture (state ' + stateName(to.getPlayerState()) + ') — crossfade impossible here without a tap');
  }
  const fadeMs = Number($('fadeSec').value) * 1000, steps = Math.max(1, Math.round(fadeMs / 100));
  for (let i = 1; i <= steps && running; i++) {
    const f = i / steps;
    from.setVolume(Math.round(100 * (1 - f)));
    to.setVolume(Math.round(100 * f));
    await sleep(fadeMs / steps);
  }
  if (!running) { fading = false; return; }
  from.pauseVideo();
  from.cueVideoById(nextVideo()); // preload the following track in the now-idle player
  active = toKey;
  counts.cycles++;
  if (ok) counts.fades++;
  fading = false;
  log('crossfade → ' + toKey + (ok ? '' : ' (incoming player never played)'));
  snapshot();
  scheduleNext();
}

async function volumeTest() {
  const p = P[active];
  if (!p) return;
  log('volume test on ' + active + ': 100 → 0 over 3 s, then back. Listen: does the level actually change?');
  for (let i = 30; i >= 0; i--) { p.setVolume(i * 100 / 30); await sleep(100); }
  log('volume test: getVolume() reports ' + p.getVolume() + ' at the bottom of the ramp');
  for (let i = 0; i <= 30; i++) { p.setVolume(i * 100 / 30); await sleep(100); }
}

function heapMB() {
  const m = performance.memory;
  return m ? (m.usedJSHeapSize / 1048576).toFixed(1) + ' / ' + (m.jsHeapSizeLimit / 1048576).toFixed(0) + ' MB' : 'n/a';
}

function snapshot() {
  log('cycle ' + counts.cycles + ' · elapsed ' + elapsed() + ' · heap ' + heapMB() + ' · buffering ' + counts.bufEvents);
}

function elapsed() {
  if (!startedAt) return '–';
  const s = Math.floor((Date.now() - startedAt) / 1000);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function saveRun() {
  if (!running) return;
  sessionStorage.setItem(RUN_KEY, JSON.stringify({ startedAt, cycles: counts.cycles, mode: $('mode').value, beat: Date.now() }));
}

function reloads() { try { return JSON.parse(localStorage.getItem(RELOADS_KEY) || '[]'); } catch (e) { return []; } }

function checkReload() {
  const raw = sessionStorage.getItem(RUN_KEY);
  if (!raw) return;
  const r = JSON.parse(raw);
  const list = reloads();
  list.push({ at: Date.now(), cycles: r.cycles, mode: r.mode, ranFor: Math.round((r.beat - r.startedAt) / 1000) });
  localStorage.setItem(RELOADS_KEY, JSON.stringify(list));
  sessionStorage.removeItem(RUN_KEY);
  const b = $('banner-reload');
  b.textContent = 'The page reloaded while a run was active (likely the tab was killed for memory). Previous run: mode ' +
    r.mode + ', ' + r.cycles + ' cycles, ' + Math.round((r.beat - r.startedAt) / 60000) + ' min. Reloads recorded so far: ' + list.length + '.';
  b.classList.remove('hidden');
}

function render() {
  $('c-elapsed').textContent = running ? elapsed() : (startedAt ? elapsed() + ' (stopped)' : '–');
  $('c-cycles').textContent = counts.cycles;
  $('c-fades').textContent = counts.fades;
  $('c-startfail').textContent = counts.startFail;
  $('c-errors').textContent = counts.errors;
  $('c-buffer').textContent = counts.bufEvents + ' / ' + (counts.bufMs / 1000).toFixed(1);
  $('c-reloads').textContent = reloads().length;
  $('c-heap').textContent = heapMB();
  for (const k of ['A', 'B']) {
    let t = '–';
    try { t = stateName(P[k].getPlayerState()) + ' · ' + P[k].getVolume() + (P[k].isMuted() ? ' (muted)' : '') + (k === active && running ? ' ◀' : ''); } catch (e) { /* */ }
    $('c-' + k.toLowerCase()).textContent = t;
  }
}

function copyLog() {
  const text = 'UA: ' + navigator.userAgent + '\nreloads: ' + JSON.stringify(reloads()) + '\n\n' + $('log').textContent;
  if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => log('log copied'), () => prompt('Copy:', text));
  else prompt('Copy:', text);
}

(function main() {
  const q = new URLSearchParams(location.search).get('v');
  $('videos').value = q || DEFAULT_VIDEOS.join(',');
  $('start').onclick = start;
  $('stop').onclick = stop;
  $('voltest').onclick = volumeTest;
  $('copylog').onclick = copyLog;
  checkReload();
  setInterval(render, 1000);
  log('UA ' + navigator.userAgent);
})();
