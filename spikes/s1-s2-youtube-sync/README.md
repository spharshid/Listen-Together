# S1/S2 — YouTube cross-device sync

**Question.** What divergence can two devices hold on YouTube when both follow the same virtual room clock through the IFrame API?

**Number it produces.** Cross-device divergence p50 / p95 / p99 (ms), steady state, over a 30-minute run. Secondary numbers: per-device |derived − `getCurrentTime()`| percentiles, seek landing error, `getCurrentTime()` update interval, and whether YouTube accepts a fine playback rate.

**Where the number goes.** TDD §3.5 — `YouTubeIframeAdapter.syncToleranceMs` (currently `250 (pending S1)`). The `getCurrentTime()` resolution note in TDD §4.2 and the fine-rate premise in TDD §3.3 are confirmed or corrected from the same run.

**Status in the plan.** Unlike the other spikes this harness is not throwaway in method: it becomes Phase 1's sync gate (plan §2, rule 4). The Python server is throwaway; Phase 1 re-implements it on Axum.

## What it does

- `server.py` — Python standard library only. It serves `static/` and offers four endpoints:
  - `GET /api/time?t0=` returns `{t0, tServer}` for Cristian offset estimation (TDD §3.2).
  - `GET /api/room` and `POST /api/room` hold one virtual clock: `{videoId, status, startedAtEpochMs, offsetMs, pausedPositionMs, version}` (TDD §3.1). The server applies the play, pause, seek and load transitions.
  - `POST /api/upload` saves a device's CSV to `results/`, so you don't have to copy files off a phone.
- `static/app.js` does the work in the page:
  - Estimates clock offset from 5 samples and keeps the one with the lowest RTT. It re-estimates every 30 s.
  - Derives `positionAt(room, serverNow())` and steers the player with the TDD §3.3 YouTube ladder:
    - below 150 ms, nothing;
    - 150–800 ms, defer, then a masked seek after 3 consecutive checks;
    - above 800 ms, a masked seek at once (120 ms volume ramp either side).
  - Samples `derived − getCurrentTime()` 4× per second and shows live p50/p95/p99.
  - Writes every sample and event to a CSV.
- `analyse.py` (standard library) merges two or more CSVs on the shared server timebase. It reports each device's error and the cross-device divergence between every pair.

### Modes

| Mode | Use |
| --- | --- |
| `ladder` (default) | The TDD §3.3 YouTube column. **Use this for the recorded number.** |
| `ladder + rate` | Premise test. Asks for 1.02×/0.98× in the 40–800 ms band and reads `getPlaybackRate()` back. If YouTube snaps the rate to 1.0 (as TDD §3.3 asserts), the log shows `rate-snapped` and the harness falls back to the ladder. The **Probe playback rates** button runs the same check by hand: it tries 1.02, 1.05, 0.98 and 0.95. **Run one `ladder + rate` pass with rate step 0.05** as well (see the smoke-test note below). |
| `off` | No corrections after the initial alignment. It shows raw drift: how fast two players walk apart unaided. |

## Devices needed

- One computer to run the server: Python 3.8 or later, nothing to install.
- **Two playback devices on the same LAN**, for example an Android phone and an iPhone, or a phone and a laptop. A third device works too; the analysis reports every pair.
- Use built-in speakers or wired headphones, **not Bluetooth**. Bluetooth adds 100–300 ms of output latency, which `getCurrentTime()` cannot see.

## How to run

1. **Pick a video.** It must be **embeddable**: many music-label uploads return error 101/150 in embeds. It should be **at least 35 minutes long** so the 30-minute run doesn't hit the end, and preferably free of ads: an ad mid-run corrupts samples, see Caveats. Long Creative Commons mixes or your own upload work well. Then do one of the following:
   - Replace `DEFAULT_VIDEO_ID` at the top of `static/app.js`.
   - Start the server with `--video <id>`.
   - Paste the ID into the Room box later.
2. **Start the server** on the computer:
   ```
   cd spikes/s1-s2-youtube-sync
   python server.py              # --port 8765 --host 0.0.0.0 --video <id>
   ```
   It prints LAN URLs like `http://192.168.1.20:8765/`. On Windows, allow Python through the firewall for private networks when prompted.
3. **On each device**, open the LAN URL. Set screen auto-lock to *never* for the run, because a backgrounded tab throttles timers and corrupts the data. Give each device a distinct **Device label**. Leave the ladder settings identical on both devices.
4. **On one device**, check the video ID in the Room box and press **Load for everyone**. The room starts playing on the server clock.
5. **On each device**, press **Join & play**. If audio does not start (common on iOS, where the gesture does not reach the cross-origin iframe), tap play inside the YouTube player. The harness logs `gesture-failed` when the player is still unstarted, cued or paused once loading has had time to finish, then corrects the position as soon as playback starts. Record that this happened: it is evidence for the TDD §4.2 autoplay constraint.
6. **Leave it for 30 minutes.** Don't touch the room controls during the measured run, so pause and seek are tested separately. Auto-upload sends each device's CSV to `results/` every 60 s and on page hide. At the end, press **Upload CSV to server** on each device; **Download CSV** is the manual alternative.
7. **Analyse** on the computer:
   ```
   python analyse.py results/
   python analyse.py results/pixel-ab12cd.csv results/iphone-9f3e01.csv --out aligned.csv
   ```
   The output shows per-device |error| (steady and all), clock-offset spread, a correction count, and the cross-device divergence for each pair, with p50/p95/p99, max, mean signed divergence and % within 30/100/250 ms.

Optional extra runs, each worth a line in the results:
- One run in `off` mode, for unaided drift.
- One run with `ladder + rate`, for the premise check.
- Pause, play and ±seek from the Room box, to watch the transition behaviour.

## Smoke test while building (not a result)

Two headless Chrome instances on one Windows desktop ran against `server.py` for about a minute with a real embed (`M7lc1UVf-VE`).
- **Pipeline:** everything ran end to end: clock min-RTT about 3 ms, masked seeks, CSV upload, and `analyse.py` cross-device output.
- **Correction:** the initial 2–4 s misalignment was corrected by one masked seek. Seeks then landed 50–160 ms behind the room, inside the 150 ms dead band, so the ladder left them there.
- **Divergence:** steady p95 was about 105 ms. That figure only demonstrates the pipeline: it was not measured on real devices.
- **Rate premise:** `getAvailablePlaybackRates()` listed only `0.25 … 2` in 0.25 steps, and a request for **1.02 snapped to 1.0** as TDD §3.3 says. But **1.05 was accepted, and 0.98 became 0.95**. The player appears to quantise to 0.05 steps rather than to the advertised list, so a ±5 % nudge band may exist on YouTube. Verify on real phones with the probe and a `ladder + rate` run at rate step 0.05, and listen for whether a 5 % tempo change is acceptable. If it holds, TDD §3.3's YouTube column needs amending.
- **Seek lead:** the landing error suggests a *seek lead* of about +100 ms is worth trying.

## Reading the numbers

- **Record the steady divergence p95, and p99, from `analyse.py`** as the S1/S2 result. Steady excludes the 3 s settle window after any seek or room change. Also record "all", which includes the post-seek transients a listener actually hears.
- **Per-device |error| tells you about the adapter, not about sync.** A constant offset in it may be no more than `getCurrentTime()` staleness.
- **`getCurrentTime()` update interval** is the resolution TDD §4.2 asks about. If it is a few hundred ms, a large part of the error is measurement staleness rather than real misalignment. The ladder therefore works on the median of the ~8 samples since the last check, not the latest one.
- **Mean seek landing error** is the median error 1.0–2.5 s after a corrective seek. If it is consistently, say, +300 ms (the player lands behind because the seek buffers), set *seek lead ms* to that value on both devices and rerun. Otherwise every seek lands outside the dead band and the ladder oscillates. The lead that works is itself a Phase 1 parameter.
- **`sync:degraded`** fires when 3 or more seeks happen within 60 s, which is the TDD §3.3 "repeated" row.

## What the number does not include

- **Clock-offset estimation error.** Each device's `serverNow()` is only an estimate, typically within ±(RTT/2). The divergence is computed on those estimates, exactly as production would compute it. The true offset error cannot be observed from inside a browser, so the clock-offset spread and min-RTT are reported alongside to bound it.
- **Audio output latency.** `getCurrentTime()` reports the media timeline, not when sound leaves the speaker. Device output paths differ by tens of ms, and by hundreds over Bluetooth.
- **Optional acoustic cross-check.** Record both devices side by side with a third phone's voice recorder, then compare a transient in an audio editor. Do this once to confirm the CSV number is in the right range.

## Caveats

- **Ads.** If a video ad plays, `getCurrentTime()` may report the ad timeline. Discard runs where an ad appeared, or note the time window.
- **Error 153** ("video player configuration error") means the embed received no Referer. The page sets `strict-origin-when-cross-origin`, but don't open `index.html` as a `file://` URL. Always go through the server.
- **Timers in background tabs** are throttled. The log records `visibility` events, and any run containing a `hidden` period should be treated as suspect.
- **Changing settings mid-run** is logged (`config` events), but the run is then no longer one condition.

## Results template

| Date | Device A (model, OS, browser) | Device B | Network | Mode | Minutes | Div. p50 | Div. p95 | Div. p99 | Within 250 ms | Seeks A/B | Landing err. | `getCurrentTime` interval | Fine rate accepted? | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| | | | | ladder | 30 | | | | | | | | | |
