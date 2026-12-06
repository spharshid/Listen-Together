# S6 — iOS background behaviour

**Question.** What exactly happens to playback on iOS when the listener locks the screen, switches tab, switches app, takes a call, or uses Control Centre? The test covers each source the app plays.

**Number it produces.** A filled matrix per browser:

> {Safari, Chrome} on iOS × {YouTube IFrame, Library `<audio>`, Library `<audio>` → Web Audio} × {screen lock, tab switch, app switch, incoming call, Control Centre open/close, Control Centre/lock-screen play-pause}

Each cell has an outcome and a timestamped event log that backs it.

**Where the number goes.** **NFR-15.8 disclosure copy**: the exact sentence the app shows iOS listeners about what will and won't keep playing. It may also raise follow-ups for TDD §4.2 (YouTube) and §4.3 (Library), for example resuming a suspended AudioContext on `visibilitychange`.

**Devices needed.**
- An **iPhone** on a current iOS, with both Safari and Chrome installed. Chrome on iOS uses WebKit, but its media-session and background handling can still differ.
- A second phone, to place the incoming call.
- A computer on the same LAN to serve the page.
- Optional: an Android phone with Chrome, as a contrast row.

## How to run

1. Put an embeddable YouTube video ID in `DEFAULT_VIDEO_ID` at the top of `s6.js`, or open the page with `?v=<id>`.
2. Serve the folder from the computer:
   ```
   cd spikes/s6-ios-background
   python -m http.server 8000
   ```
   On the iPhone, open `http://<computer-ip>:8000/`.
   - **HTTPS caveat:** some APIs are gated on a secure context. The log's first line records `secure context true/false`.
   - The Media Session API drives lock-screen and Control Centre controls, and may be unavailable without a secure context. If the log shows `mediaSession — not available`, serve over HTTPS instead and note it in the results. A tunnel is not acceptable here, because nothing may depend on an external service, so use a local self-signed certificate.
3. For each **source** (radio buttons), for each **action** (matrix rows):
   1. Press **Start source**. You should hear the YouTube video, or the Library stand-in: a soft tone, a tick each second and a high tick every 10 s.
   2. Optionally, **Add marker…** ("locking now").
   3. Do the action. Wait about 30 s, listening the whole time: does audio continue?
   4. Return to the page. The log line for `visibilitychange → visible` gives an automatic verdict, either `KEPT PLAYING`, `PAUSED while away` or `PARTLY played`. It is computed from how far the media position advanced against wall-clock time.
   5. Record the outcome and anything heard in the matrix cell, such as "audio stopped about 3 s after lock".
   6. Press **Stop** before the next cell.
4. Fill in the **Browser** field, then press **Copy matrix as Markdown** and **Copy log** (or **Download log**). Repeat the whole matrix in the other browser. The log and matrix persist in `localStorage` per browser, and survive the page being reloaded or killed.

### What the page logs

All entries carry an ISO timestamp, kept across reloads:

| Area | Events |
| --- | --- |
| Page | `page-load` (navigation type: a `reload` after an action means the tab was killed), `visibilitychange` (with media position and AudioContext state), `pagehide` / `pageshow` (`persisted` = back/forward cache), `freeze` / `resume`, `focus` / `blur`, `online` / `offline` |
| Timers | `timer-gap`: JS did not run for more than 2.5 s, meaning it was suspended in the background |
| `<audio>` | `play`, `playing`, `pause`, `waiting`, `stalled`, `suspend`, `ended`, `error`, `play-rejected` |
| Web Audio | `audioctx:state`, including Safari's `interrupted` state during calls, plus resume attempts |
| YouTube | `youtube:state` with position, `youtube:error` |
| Media Session | `mediaSession:play` / `pause` / … when lock-screen or Control Centre buttons are pressed |

### About the sources

- **Library · `<audio>`** — a generated 5-minute WAV (11 kHz mono) played from a same-origin blob URL. This is the transport `LibraryAdapter` uses (TDD §4.3), with the server stream replaced.
- **Library · `<audio>` → Web Audio** — the same element routed through `createMediaElementSource` → gain → destination. This is how the immersive pipeline consumes it (TDD §5.1). iOS treats an element feeding an AudioContext differently from a bare element: the context can be suspended or interrupted. That difference is the main thing this column exists to find.
- **YouTube IFrame** — the embed at 300×200 with `playsinline`.

## Results template

Copy one block per browser; the page's **Copy matrix as Markdown** produces this format.

**Safari / iOS __** — device: ____

| Action | YouTube IFrame | Library · `<audio>` | Library · `<audio>` → Web Audio |
| --- | --- | --- | --- |
| Screen lock, 30 s, unlock | | | |
| Tab switch, 30 s, return | | | |
| App switch, 30 s, return | | | |
| Incoming call (decline) / FaceTime audio | | | |
| Control Centre open, then close | | | |
| Control Centre / lock-screen play-pause | | | |

**Chrome / iOS __** — device: ____

| Action | YouTube IFrame | Library · `<audio>` | Library · `<audio>` → Web Audio |
| --- | --- | --- | --- |
| Screen lock, 30 s, unlock | | | |
| Tab switch, 30 s, return | | | |
| App switch, 30 s, return | | | |
| Incoming call (decline) / FaceTime audio | | | |
| Control Centre open, then close | | | |
| Control Centre / lock-screen play-pause | | | |

Then draft the NFR-15.8 sentence from the matrix. For example: "On iPhone, YouTube tracks pause when the screen locks; library tracks keep playing." Use only what was observed.
