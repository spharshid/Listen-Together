# S3 — Two concurrent IFrame players on mobile

**Question.** Do two concurrent YouTube IFrame players exhaust memory on a low-end phone? A crossfade (FR-8.10) needs the next track preloaded in a second player (TDD §4.4).

**Number it produces.** For each device, mode and duration:
- memory at start and at peak;
- whether the tab was killed or reloaded;
- crossfades completed, against cycles attempted.

Three yes/no findings come out of the same run, and any one of them can decide the question by itself:
- Can the idle player start **outside a user gesture**?
- Does `setVolume()` **audibly** ramp? On iOS, media element volume is read-only, so a YouTube volume ramp may do nothing.
- Does the tab survive 30 minutes?

**Where the number goes.** The FR-8.10 decision on YouTube: **build or decline**, recorded in TDD §4.4. That section currently says "if they do [exhaust memory], crossfade is Library-only". A decline is equally justified by a failed gesture or a silent volume ramp.

**Devices needed.**
- A **low-end Android** phone (2–3 GB RAM if possible) running Chrome, plus a computer with Chrome and a USB cable.
- An **iPhone** running Safari. A Mac is needed for Safari Web Inspector. Without one, only the reload counter and the "tab was reloaded" banner are available, and those remain valid evidence.

## How to run

1. **Pick videos.** Put at least two embeddable video IDs, three are better, each over a minute long, in `DEFAULT_VIDEOS` at the top of `s3.js`. Alternatively, open the page with `?v=id1,id2,id3`.
2. **Serve the folder** on the computer. The IFrame API needs an http(s) origin with a Referer, so `file://` won't work:
   ```
   cd spikes/s3-dual-iframe-memory
   python -m http.server 8000
   ```
   Then open `http://<computer-ip>:8000/` on the phone.
3. **Baseline run.** Set mode **single**, press **Start**, run for 10 minutes and capture memory. This gives the cost of one player.
4. **Test run.** Reload the page, set mode **dual**, press **Start**, and run for **30 minutes or more** with the screen kept on. Capture memory at start, then every 5 minutes.
5. Press **Volume-ramp audibility test** once during the dual run and listen for whether the level actually falls.
6. At the end, press **Copy log** and paste it into your notes.

The page shows these counters:
- elapsed time and cycles;
- crossfades completed;
- **idle player failed to start**, counted when the incoming player did not reach `playing` within 6 s of a programmatic `playVideo()`;
- player errors;
- buffering events and total buffering time;
- **page reloads seen**: a run in progress is kept in `sessionStorage`, so a reload mid-run means the content process was killed;
- the main-frame JS heap, in Chrome only, which excludes the iframes.

### Capturing memory — Android (Chrome)

1. On the phone, enable **Developer options**, then **USB debugging**. Connect the phone to the computer.
2. On the computer, open `chrome://inspect/#devices` in Chrome and press **inspect** under the S3 tab.
3. Open the **Performance monitor** panel (`Ctrl+Shift+P`, then "Show Performance monitor"). Watch **JS heap size**, **DOM nodes** and **Documents**. Documents should read 3 in dual mode: the page plus two iframes.
4. In the **Memory** panel, take a heap snapshot at start and at 30 minutes.
5. **The number that matters is total process memory**, because the iframes may run in other renderer processes:
   ```
   adb shell dumpsys meminfo com.android.chrome         # browser process
   adb shell dumpsys meminfo | grep -i -E "chrome|sandboxed_process|privileged_process"
   ```
   Record the **Total PSS** of the Chrome renderer (`sandboxed_process*`) entries at start, every 5 minutes, and at the end. Low-end devices often skip site isolation, so both iframes may share the page's renderer.

### Capturing memory — iPhone (Safari)

1. On the iPhone, open **Settings → Safari → Advanced** and turn on **Web Inspector**. Connect the iPhone to a Mac.
2. On the Mac, enable Safari **Settings → Advanced → Show features for web developers**. Then choose **Develop → [iPhone] → [S3 page]**.
3. In **Timelines**, enable **Memory**, record for a few minutes at start and again at 30 minutes, and note total and peak.
4. **Without a Mac:** run the 30 minutes and watch for the red "page reloaded" banner. iOS kills and reloads the content process under memory pressure, and the page counts this.

## Reading the result

- **Build** YouTube crossfade if all of these hold:
  - dual mode survives 30 minutes on both phones with no reload;
  - its memory stays reasonable against the single-mode baseline;
  - the idle player starts programmatically;
  - the volume ramp is audible.
- **Decline**, making crossfade Library-only per TDD §4.4, if any one of them fails. Record which one failed: the reason goes into FR-8.9-style copy for YouTube tracks.
- **Prime player B inside the Start gesture** is on by default. It starts B muted during the tap, a common way around the gesture rule. If start failures appear with priming on, the workaround does not hold on that device. Run once with it off as well.

## Results template

| Device (model, RAM) | OS / browser | Mode | Minutes | Memory start | Memory peak | Memory end | Reloads | Cycles | Crossfades OK | Idle-start failures | Volume ramp audible? | Buffering events | Verdict / notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| | | single | 10 | | | | | | n/a | n/a | | | |
| | | dual | 30 | | | | | | | | | | |
