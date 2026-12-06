# S9 — Convolver latency

**Question.** Does the convolution reverb in the immersive chain add delay that a listener could mistake for loss of sync?

**Number it produces.** For each preset (Deep field, Concert, Studio, Chill):
- **onset shift**, in ms: the convolver path against dry;
- **energy-centroid shift**, in ms: over the whole response and over the first 80 ms;
- **C80** clarity, in dB.

Two further variants isolate the convolver alone and the compressor alone. A realtime cross-check confirms the offline onset numbers. The page also shows the live `baseLatency` / `outputLatency` with and without the graph.

**Where the number goes.** The FR-8.5 AC2 threshold: "no perceptible added latency". The same figures back TDD §5.2's rule that impulse responses stay short enough not to read as lost sync. Compare them with the Library tolerance of 30 ms (TDD §3.5).

**Devices needed.** None special. Run it in Chrome, Firefox and Safari on a desktop, and in Safari on an iPhone, because each engine has its own convolver. Each browser is one row in the results.

## How to run

The page is static and needs no server:

- Open `index.html` directly from disk (works in Chrome and Firefox), **or**
- serve the folder, which Safari, iOS and Android need, then open `http://<computer-ip>:8000/` on the phone:
  ```
  cd spikes/s9-convolver-latency
  python -m http.server 8000
  ```

Press the three buttons in order:

1. **Run offline render** — this is the measurement. The page renders a one-sample stereo impulse at 48 kHz through each variant and measures it against a dry render:

   | Variant | Graph | What it tells you |
   | --- | --- | --- |
   | `wet-only` | convolver alone | whether the convolver itself adds processing delay; expect 0 |
   | `mix` | dry + convolver at the prototype wet/dry ratio (`dry = 1 − wet·0.35`) | what a listener of a plain reverb hears |
   | `full` | the prototype chain at intensity 100 %: flat EQ, Haas width delay on R (`width × 18 ms`), convolver, neutral compressor | what the shipped graph would do |
   | `compressor` | DynamicsCompressor alone at threshold 0, ratio 1 | isolates its fixed look-ahead; Blink/WebKit use about 6 ms |

   The IRs match the prototype's `makeIR`: low-passed noise × (1 − t/T)^2.6, stereo, normalised by the ConvolverNode. They use a seeded PRNG, so runs are reproducible, and results are averaged over N seeds (default 3).
2. **Run realtime check** — the same impulse goes through a running AudioContext. Dry is captured on the left and processed (mono downmix) on the right, in the same ScriptProcessor buffers, so recorder latency cancels out. Chrome runs long-IR convolution partly on a background thread in realtime contexts only, so this confirms the offline result holds live. It is silent.
3. **Measure live latency** — reads `baseLatency` and `outputLatency` for `latencyHint` interactive and playback: first with no graph, then with each preset's full chain running inaudibly. Expect these **not** to change with the graph, because they describe the device output path. That is why step 1, not this step, answers the question. A difference between devices is still useful context for TDD §3.5.

Use **Copy table as Markdown** to paste results.

## Reading the result

- **Onset shift** is the number that can read as lost sync. Web Audio's ConvolverNode is specified to be zero-latency, so `wet-only` and `mix` should show about 0 ms. Anything else is a browser finding worth recording.
- **The Haas delay** in `full` delays the **dry part of the R channel** by `width × 18 ms`: up to 18 ms for Deep field. The wet signal on R is not delayed, but after ConvolverNode normalisation it is too quiet to trip the onset threshold. In practice, then, the R onset shows compressor plus Haas. The realtime check down-mixes to mono, so there the Haas delay is masked by L and only the compressor shows.
- **First reading** (headless Chrome, desktop, while building the spike): every `wet-only` and `mix` onset was 0.00–0.02 ms; `compressor` was 6.00 ms; `full` was L 6 ms, R 11.4–24 ms. The worst case was Deep field R at 24 ms: 6 compressor + 18 Haas, uncomfortably close to the 30 ms Library tolerance. The realtime check agreed. Treat this as a smoke test, not the result: rerun on real devices and browsers.
- **Compressor look-ahead** is added to every channel in `full`. It is a constant shift for everyone using the immersive path, but it does change the listener's alignment against a non-immersive listener in the same room.
- **The centroid shift** is the perceived "smear". It will be tens to hundreds of ms for long presets such as Concert at 3.4 s. It is not delay: the direct sound still arrives on time. The **early (0–80 ms) centroid** is the better proxy for whether transients feel late. If it exceeds about 30 ms for a preset, that preset's wet level or IR length may need trimming. That is the FR-8.5 AC2 decision.

## Results template

| Browser / device | Preset | `wet-only` onset | `mix` onset | `full` onset L / R | `compressor` onset | Early centroid (mix) | C80 (mix) | Realtime `mix` onset | baseLatency / outputLatency | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| | Deep field | | | | | | | | | |
| | Concert | | | | | | | | | |
| | Studio | | | | | | | | | |
| | Chill | | | | | | | | | |
