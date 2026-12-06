/* S9 convolver latency spike. Throwaway; produces a number for FR-8.5 AC2. Plain ES2017. */
'use strict';

// Prototype presets (prototype.html PRE) — decay seconds, wet ratio, width, soft IR.
const PRESETS = {
  deep:    { name: 'Deep field', decay: 2.4, wet: 0.50, width: 1.00, soft: 0 },
  concert: { name: 'Concert',    decay: 3.4, wet: 0.62, width: 0.65, soft: 0 },
  studio:  { name: 'Studio',     decay: 0.5, wet: 0.22, width: 0.30, soft: 0 },
  chill:   { name: 'Chill',      decay: 1.6, wet: 0.42, width: 0.50, soft: 1 },
};
const VARIANTS = {
  'wet-only':   'convolver alone (isolates convolver processing delay)',
  'mix':        'dry + convolver at the prototype wet/dry ratio',
  'full':       'prototype chain: EQ (flat) → dry/Haas width + convolver → compressor (neutral)',
  'compressor': 'DynamicsCompressor alone at neutral settings (isolates its look-ahead)',
};
const SR = 48000;
const IMPULSE_AT = 0.1;      // s
const EARLY_MS = 80;         // C80 / early-centroid window
const ONSET_DB = -20;        // onset threshold relative to channel peak

// Seeded PRNG so runs are reproducible (the prototype uses Math.random; same distribution).
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Same shape as prototype.html makeIR: low-passed noise × (1 − t/T)^2.6.
function fillIR(channels, len, soft, seed) {
  const rnd = mulberry32(seed);
  const k = soft ? 0.22 : 0.6;
  for (const d of channels) {
    let lp = 0;
    for (let i = 0; i < len; i++) {
      lp += ((rnd() * 2 - 1) - lp) * k;
      d[i] = lp * Math.pow(1 - i / len, 2.6);
    }
  }
}

function makeIR(ctx, dur, soft, seed) {
  const len = Math.floor(ctx.sampleRate * dur);
  const b = ctx.createBuffer(2, len, ctx.sampleRate);
  fillIR([b.getChannelData(0), b.getChannelData(1)], len, soft, seed);
  return b;
}

// Builds a variant from src; returns the output node. Mirrors prototype audioInit/applyAudio
// at intensity 100 %, flat EQ, night mode off.
function buildChain(ctx, src, P, variant, ir) {
  const G = (v) => { const g = ctx.createGain(); g.gain.value = v; return g; };
  const out = G(1);
  const neutralComp = () => {
    const c = ctx.createDynamicsCompressor();
    c.threshold.value = 0; c.ratio.value = 1; c.knee.value = 0;
    return c;
  };
  if (variant === 'dry') { src.connect(out); return out; }
  if (variant === 'compressor') { const c = neutralComp(); src.connect(c); c.connect(out); return out; }
  const conv = ctx.createConvolver();
  conv.buffer = ir; // normalize = true (default), as in the prototype
  if (variant === 'wet-only') { src.connect(conv); conv.connect(out); return out; }
  if (variant === 'mix') {
    const dry = G(1 - P.wet * 0.35), wet = G(P.wet);
    src.connect(dry); dry.connect(out);
    src.connect(conv); conv.connect(wet); wet.connect(out);
    return out;
  }
  // 'full'
  const bq = (type, f, q) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; if (q) b.Q.value = q; b.gain.value = 0; return b; };
  const bass = bq('lowshelf', 150), voc = bq('peaking', 1800, 0.8), tre = bq('highshelf', 5500);
  const dry = G(1 - P.wet * 0.35);
  dry.channelCount = 2; dry.channelCountMode = 'explicit'; dry.channelInterpretation = 'speakers';
  const split = ctx.createChannelSplitter(2), merge = ctx.createChannelMerger(2);
  const haas = ctx.createDelay(0.05); haas.delayTime.value = P.width * 0.018;
  const wet = G(P.wet), comp = neutralComp();
  src.connect(bass); bass.connect(voc); voc.connect(tre);
  tre.connect(dry); tre.connect(conv); conv.connect(wet);
  dry.connect(split); split.connect(merge, 0, 0); split.connect(haas, 1); haas.connect(merge, 0, 1);
  merge.connect(comp); wet.connect(comp); comp.connect(out);
  return out;
}

// ------------------------------------------------------------------ metrics (pure)
function channelMetrics(x, sr, refStart) {
  let peak = 0, peakAt = 0;
  for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > peak) { peak = a; peakAt = i; } }
  const thr = Math.max(1e-6, peak * Math.pow(10, ONSET_DB / 20));
  let onset = -1;
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) >= thr) { onset = i; break; }
  const start = refStart === undefined ? Math.max(0, onset) : refStart;
  const earlyEnd = start + Math.round(sr * EARLY_MS / 1000);
  let e = 0, et = 0, ee = 0, eet = 0, late = 0;
  for (let i = start; i < x.length; i++) {
    const p = x[i] * x[i];
    e += p; et += p * i;
    if (i < earlyEnd) { ee += p; eet += p * i; } else late += p;
  }
  return {
    peak,
    onsetMs: onset < 0 ? NaN : onset / sr * 1000,
    peakMs: peakAt / sr * 1000,
    centroidMs: e > 0 ? et / e / sr * 1000 : NaN,
    earlyCentroidMs: ee > 0 ? eet / ee / sr * 1000 : NaN,
    c80: late > 0 ? 10 * Math.log10(ee / late) : Infinity,
  };
}

function shifts(m, ref) {
  return {
    onset: m.onsetMs - ref.onsetMs,
    peak: m.peakMs - ref.peakMs,
    centroid: m.centroidMs - ref.centroidMs,
    early: m.earlyCentroidMs - ref.earlyCentroidMs,
    c80: m.c80,
  };
}

if (typeof module !== 'undefined') { // node self-test hook
  module.exports = { channelMetrics, shifts, fillIR, mulberry32, PRESETS };
}
if (typeof window === 'undefined') { /* node: stop here */ } else {

// ------------------------------------------------------------------ browser
const $ = (id) => document.getElementById(id);
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(2) : (x === Infinity ? '∞' : '–'));
const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
const AC = window.AudioContext || window.webkitAudioContext;

function impulseSource(ctx) {
  const b = ctx.createBuffer(2, 1, ctx.sampleRate);
  b.getChannelData(0)[0] = 1; b.getChannelData(1)[0] = 1;
  const s = ctx.createBufferSource(); s.buffer = b;
  return s;
}

function render(ctx) {
  return new Promise((resolve, reject) => {
    ctx.oncomplete = (e) => resolve(e.renderedBuffer);
    const p = ctx.startRendering();
    if (p && p.then) p.then(resolve, reject);
  });
}

async function renderVariant(P, variant, seed) {
  const len = Math.ceil(SR * (IMPULSE_AT + P.decay + 0.6));
  const ctx = new OAC(2, len, SR);
  const src = impulseSource(ctx);
  const ir = makeIR(ctx, P.decay, P.soft, seed);
  buildChain(ctx, src, P, variant, ir).connect(ctx.destination);
  src.start(IMPULSE_AT);
  const buf = await render(ctx);
  return [buf.getChannelData(0), buf.getChannelData(1)];
}

async function runOffline() {
  const out = $('offline-out');
  const seeds = Math.max(1, Math.min(20, Number($('seeds').value) || 3));
  out.innerHTML = '<p>rendering…</p>';
  const rows = [];
  const worst = { onset: 0, onsetAt: '', early: 0, earlyAt: '', onsetFull: 0, onsetFullAt: '' };
  for (const key of Object.keys(PRESETS)) {
    const P = PRESETS[key];
    const dry = await renderVariant(P, 'dry', 1);
    const ref = dry.map((x) => channelMetrics(x, SR));
    for (const variant of Object.keys(VARIANTS)) {
      const acc = [null, null];
      for (let s = 0; s < seeds; s++) {
        const ch = await renderVariant(P, variant, 1000 + s);
        ch.forEach((x, c) => {
          const sh = shifts(channelMetrics(x, SR, Math.round(ref[c].onsetMs / 1000 * SR)), ref[c]);
          if (!acc[c]) acc[c] = { onset: 0, peak: 0, centroid: 0, early: 0, c80: 0 };
          for (const k of Object.keys(sh)) acc[c][k] += sh[k] / seeds;
        });
      }
      acc.forEach((a, c) => {
        rows.push([P.name, variant, c ? 'R' : 'L', a.onset, a.peak, a.centroid, a.early, a.c80]);
        if (variant === 'mix' || variant === 'full') {
          if (Math.abs(a.onset) > Math.abs(worst.onset)) { worst.onset = a.onset; worst.onsetAt = P.name + ' ' + variant + ' ' + (c ? 'R' : 'L'); }
          if (Math.abs(a.early) > Math.abs(worst.early)) { worst.early = a.early; worst.earlyAt = P.name + ' ' + variant + ' ' + (c ? 'R' : 'L'); }
        }
      });
    }
  }
  const head = ['Preset', 'Variant', 'Ch', 'Onset shift ms', 'Peak shift ms', 'Centroid shift ms', 'Early (0–80 ms) centroid shift ms', 'C80 dB'];
  out.innerHTML =
    '<table><tr>' + head.map((h) => '<th>' + h + '</th>').join('') + '</tr>' +
    rows.map((r) => '<tr>' + r.map((v, i) => '<td>' + (i < 3 ? v : f1(v)) + '</td>').join('') + '</tr>').join('') +
    '</table>' +
    '<div class="verdict">S9 result (dry+wet variants "mix"/"full"):\n' +
    '  worst onset shift      : ' + f1(worst.onset) + ' ms  (' + worst.onsetAt + ')\n' +
    '  worst early-centroid   : ' + f1(worst.early) + ' ms  (' + worst.earlyAt + ')\n' +
    'Compare with the Library sync tolerance (30 ms, TDD §3.5). Onset shift is what can read as lost sync;\n' +
    'centroid shift is perceived smear, not delay. Record both in FR-8.5 AC2. Variants: ' +
    Object.keys(VARIANTS).map((k) => k + ' = ' + VARIANTS[k]).join('; ') + '.</div>' +
    '<p><button id="copy-offline">Copy table as Markdown</button></p>';
  $('copy-offline').onclick = () => copyMarkdown(head, rows);
}

function copyMarkdown(head, rows) {
  const md = '| ' + head.join(' | ') + ' |\n|' + head.map(() => ' --- ').join('|') + '|\n' +
    rows.map((r) => '| ' + r.map((v, i) => (i < 3 ? v : f1(v))).join(' | ') + ' |').join('\n') + '\n';
  if (navigator.clipboard) navigator.clipboard.writeText(md).then(() => alert('Copied'), () => prompt('Copy:', md));
  else prompt('Copy:', md);
}

// --- realtime: dry → L, processed (mono downmix) → R, captured in the same buffers
async function realtimeOnce(ctx, P, variant, seed) {
  const mono = () => { const g = ctx.createGain(); g.channelCount = 1; g.channelCountMode = 'explicit'; g.channelInterpretation = 'speakers'; return g; };
  const src = impulseSource(ctx);
  const merger = ctx.createChannelMerger(2);
  const dryMono = mono(), procMono = mono();
  src.connect(dryMono); dryMono.connect(merger, 0, 0);
  buildChain(ctx, src, P, variant, makeIR(ctx, P.decay, P.soft, seed)).connect(procMono);
  procMono.connect(merger, 0, 1);
  const sp = ctx.createScriptProcessor(4096, 2, 2);
  const silent = ctx.createGain(); silent.gain.value = 0;
  merger.connect(sp); sp.connect(silent); silent.connect(ctx.destination);
  const L = [], R = [];
  const need = Math.ceil(ctx.sampleRate * 1.2);
  let got = 0;
  await new Promise((resolve) => {
    sp.onaudioprocess = (e) => {
      if (got >= need) return;
      L.push(new Float32Array(e.inputBuffer.getChannelData(0)));
      R.push(new Float32Array(e.inputBuffer.getChannelData(1)));
      got += e.inputBuffer.length;
      if (got >= need) resolve();
    };
    src.start(ctx.currentTime + 0.3);
  });
  sp.onaudioprocess = null;
  try { merger.disconnect(); sp.disconnect(); silent.disconnect(); } catch (e) { /* */ }
  const cat = (parts) => { const a = new Float32Array(got); let o = 0; for (const p of parts) { a.set(p, o); o += p.length; } return a; };
  const mL = channelMetrics(cat(L), ctx.sampleRate), mR = channelMetrics(cat(R), ctx.sampleRate);
  return { dryOnset: mL.onsetMs, shift: mR.onsetMs - mL.onsetMs };
}

async function runRealtime() {
  const out = $('realtime-out');
  out.innerHTML = '<p>running (about 15 s)…</p>';
  const ctx = new AC();
  await ctx.resume();
  if (!ctx.createScriptProcessor) { out.innerHTML = '<p>ScriptProcessorNode unavailable in this browser.</p>'; return; }
  const rows = [];
  for (const key of Object.keys(PRESETS)) {
    for (const variant of ['wet-only', 'mix', 'full', 'compressor']) {
      const r = await realtimeOnce(ctx, PRESETS[key], variant, 1000);
      rows.push([PRESETS[key].name, variant, r.shift, r.dryOnset]);
    }
  }
  await ctx.close();
  const head = ['Preset', 'Variant', 'Onset shift vs dry (ms, realtime)', 'dry onset in capture (ms)'];
  out.innerHTML = '<p class="muted">sampleRate ' + ctx.sampleRate + ' Hz</p><table><tr>' + head.map((h) => '<th>' + h + '</th>').join('') + '</tr>' +
    rows.map((r) => '<tr>' + r.map((v, i) => '<td>' + (i < 2 ? v : f1(v)) + '</td>').join('') + '</tr>').join('') + '</table>' +
    '<p><button id="copy-rt">Copy table as Markdown</button></p>';
  $('copy-rt').onclick = () => copyMarkdown(head, rows);
}

// --- live latency
function noiseSource(ctx) {
  const b = ctx.createBuffer(2, ctx.sampleRate, ctx.sampleRate);
  const rnd = mulberry32(7);
  for (let c = 0; c < 2; c++) { const d = b.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] = (rnd() * 2 - 1) * 0.1; }
  const s = ctx.createBufferSource(); s.buffer = b; s.loop = true;
  return s;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function runLive() {
  const out = $('live-out');
  out.innerHTML = '<p>measuring…</p>';
  const rows = [];
  for (const hint of ['interactive', 'playback']) {
    let ctx;
    try { ctx = new AC({ latencyHint: hint }); } catch (e) { ctx = new AC(); }
    await ctx.resume();
    const read = (graph) => rows.push([hint, graph, ctx.baseLatency, ctx.outputLatency, ctx.sampleRate]);
    const idle = noiseSource(ctx); const mute = ctx.createGain(); mute.gain.value = 0;
    idle.connect(mute); mute.connect(ctx.destination); idle.start();
    await wait(700);
    read('none (silent source only)');
    for (const key of Object.keys(PRESETS)) {
      const P = PRESETS[key];
      const src = noiseSource(ctx);
      const quiet = ctx.createGain(); quiet.gain.value = 0.0001; // inaudible but non-silent, so the convolver runs
      buildChain(ctx, src, P, 'full', makeIR(ctx, P.decay, P.soft, 1)).connect(quiet);
      quiet.connect(ctx.destination);
      src.start();
      await wait(700);
      read('full chain · ' + P.name);
      src.stop(); quiet.disconnect();
    }
    idle.stop();
    await ctx.close();
  }
  const ms = (s) => (typeof s === 'number' ? (s * 1000).toFixed(1) : 'n/a');
  const head = ['latencyHint', 'Graph', 'baseLatency ms', 'outputLatency ms', 'sampleRate'];
  out.innerHTML = '<table><tr>' + head.map((h) => '<th>' + h + '</th>').join('') + '</tr>' +
    rows.map((r) => '<tr><td>' + r[0] + '</td><td>' + r[1] + '</td><td>' + ms(r[2]) + '</td><td>' + ms(r[3]) + '</td><td>' + r[4] + '</td></tr>').join('') +
    '</table><p class="muted">"n/a" = the browser does not expose the property.</p>';
}

function guard(fn) {
  return () => fn().catch((e) => { alert('Failed: ' + e); console.error(e); });
}

$('env').textContent = navigator.userAgent + '\nOfflineAudioContext: ' + !!OAC + '   AudioContext: ' + !!AC;
$('run-offline').onclick = guard(runOffline);
$('run-realtime').onclick = guard(runRealtime);
$('run-live').onclick = guard(runLive);
}
