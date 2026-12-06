# fixtures

## `sync-vectors.json`: golden cases for the room clock

The server is Rust and the client is TypeScript, so `position_at` and the playback transitions are written twice (TDD §3.6):

| Language | Implementation | Test that loads this file |
| --- | --- | --- |
| Rust | `server/src/clock.rs` | `clock.rs` unit tests |
| TypeScript | `web/src/sync/positionAt.ts` | `web/src/sync/positionAt.test.ts` |

Both suites run **every** case. If the rules change in one language but not the other, the other suite fails. To change a rule, change this file first, then both implementations.

This README is the specification. You can implement either side from it alone.

---

## File format

```jsonc
{
  "version": 1,              // format version; bump on any breaking change to this schema
  "description": "...",
  "cases": [ /* PositionCase | TransitionCase, in any order */ ]
}
```

### Naming

All keys are **camelCase**. That matches `RoomPlaybackState` in TDD §3.1 and the field names in TDD §6 (`allowGuestQueue`, `expectedVersion`, `afterItemId`). On the Rust side, use `#[serde(rename_all = "camelCase")]`, so the same serde types serve this file and the wire protocol.

### `RoomPlaybackState`

| Field | JSON type | Rust | Meaning |
| --- | --- | --- | --- |
| `trackId` | string or `null` | `Option<String>` | `null` exactly when `status` is `"idle"` |
| `sourceId` | `"youtube"` or `"library"` | enum, `rename_all = "lowercase"` | Source of the current track. Kept when the room goes idle |
| `status` | `"playing"`, `"paused"` or `"idle"` | enum, `rename_all = "lowercase"` | |
| `startedAtEpochMs` | integer | `i64` | Server wall clock (epoch ms) at the last anchor |
| `offsetMs` | integer | `i64` | Track position (ms) at `startedAtEpochMs`. **May be negative** (see below) |
| `pausedPositionMs` | integer | `i64` | Track position (ms) reported while not playing |
| `version` | integer | `i64` | Monotonic; see the version rule |

### Case kinds

Every case has a unique `name` (`"<kind>/<slug>"`), a `kind`, and an optional human-readable `note`. Ignore `note` in code.

**Position case.** Assert `position_at(state, nowMs) == expectedPositionMs`.

```json
{ "name": "position/...", "kind": "position", "note": "...",
  "state": { /* RoomPlaybackState */ }, "nowMs": 1765000012345, "expectedPositionMs": 12345 }
```

**Transition case.** Assert `apply_transition(state, event) == expectedState`, comparing every field.

```json
{ "name": "transition/...", "kind": "transition", "note": "...",
  "state": { /* RoomPlaybackState */ }, "event": { /* PlaybackEvent */ }, "expectedState": { /* RoomPlaybackState */ } }
```

### `PlaybackEvent`

Internally tagged by `type`. Every event carries `nowMs`: the server's wall clock when it applies the event.

| `type` | Other fields |
| --- | --- |
| `"play"` | none |
| `"pause"` | none |
| `"seek"` | `positionMs`: integer, the target track position |
| `"changeTrack"` | `trackId`: string · `sourceId`: `"youtube"` or `"library"` · `autoplay`: boolean |
| `"stop"` | none |

In Rust: `#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]` on the enum. Without `rename_all_fields` (serde 1.0.183 or later), the variant fields `nowMs` and `positionMs` will not deserialise.

`changeTrack` covers **skip, natural advance, and loading the first track**. Which track comes next is queue logic, not clock logic. The clock only learns the result. `stop` is "the queue is exhausted".

---

## Rules

### R1: `position_at` is exactly the TDD §3.1 formula

```
position_at(s, now) = s.status == playing ? s.offsetMs + (now - s.startedAtEpochMs)
                                          : s.pausedPositionMs      // paused and idle
```

- **No lower clamp.** If `now` is before `startedAtEpochMs` (client clock skew), the result can be negative. So can a negative `offsetMs`, which marks a scheduled lead-in: the track starts `-offsetMs` ms after `startedAtEpochMs`. A negative result means "starts in |result| ms". The caller (an adapter) decides what to do with it.
- **No upper clamp.** The state has no duration, and the TDD does not ask `position_at` to clamp. A position past the end of the track is reported as is. The server's advance (`changeTrack` at the track boundary) moves the room on, and each adapter clamps to its own media.
- Playing reads `offsetMs` and ignores `pausedPositionMs`. Paused and idle read `pausedPositionMs` and ignore both `offsetMs` and the clock. The vectors include deliberately inconsistent states to check that each status reads the right field.

### R2: every effective transition re-anchors

An effective transition with position `p` produces:

```
startedAtEpochMs = event.nowMs
offsetMs         = max(0, p)
pausedPositionMs = max(0, p)
version          = state.version + 1
```

All other fields are copied unless the event's row below says otherwise. **Positions written into state are clamped at 0** (R1's "no clamp" applies only to the read). There is no upper clamp in either. After any effective transition, `offsetMs == pausedPositionMs`.

| Event | `idle` | `paused` | `playing` |
| --- | --- | --- | --- |
| `play` | no-op | → `playing`, `p = pausedPositionMs` | no-op |
| `pause` | no-op | no-op | → `paused`, `p = position_at(state, nowMs)` |
| `seek` | no-op | stays `paused`, `p = positionMs` | stays `playing`, `p = positionMs` |
| `changeTrack` | → `playing` if `autoplay` else `paused`; `trackId` and `sourceId` from the event; `p = 0` | same | same |
| `stop` | no-op | → `idle`, `trackId = null`, `sourceId` kept, `p = 0` | same as paused |

Notes:

- `play` from paused resumes from `pausedPositionMs`, not from `offsetMs`.
- `pause` takes its position from the clock, not from the stored `pausedPositionMs`.
- `changeTrack` to the **same** `trackId` is still effective: it restarts at 0 and bumps the version.
- `seek` is effective even when the target equals the current position. It is an explicit command, and re-anchoring is the point.
- Bounding a seek by the track's duration belongs to the event handler, which knows the queue item. The clock does not do it (see `transition/seek-past-end-not-clamped`).

### R3: version

- An effective transition adds exactly **1**. A no-op returns the state **unchanged, version included**, and the server does not broadcast it (TDD §3.1: "broadcast only on change").
- `version` never decreases. Each suite checks this on every transition case: `expected.version - state.version` is 1 if the state changed and 0 if not.

### R4: integers and range

- Every number in the file is an integer. There are no fractions and no floats. Milliseconds are whole.
- Every value fits in **±(2^53 − 1)** (`Number.MAX_SAFE_INTEGER`), so a JS `number` and a Rust `i64` represent it exactly. Rust uses `i64` throughout: never `i32`/`u32`, and not `u64`, because positions may be negative. The vectors cross 2^31, 2^32 and reach 2^53 − 1 to catch narrower types.
- The TypeScript suite also checks `Number.isSafeInteger` on every number in the file.

### R5: purity

`position_at` and `apply_transition` read no clock and have no side effects. The caller passes `now`: `Date.now()` on the server, `serverNow()` (TDD §3.2) on the client. `apply_transition` returns a new state and never mutates its input. Only the server applies transitions to real room state (invariant I1). The client implements them only so both suites run the same vectors.

---

## Coverage

| Area | Cases |
| --- | --- |
| idle / paused / playing reads | `position/idle-*`, `position/paused-*`, `position/playing-*` |
| clock skew (`now` before `startedAt`) | `position/skew-*`, `position/paused-now-before-startedAt`, `transition/pause-before-startedAt-clamps-to-zero` |
| negative offsets | `position/negative-offset-*`, `transition/pause-during-lead-in-clamps-to-zero`, `transition/seek-negative-clamps-to-zero` |
| past track end | `position/past-track-end-not-clamped`, `transition/pause-past-track-end-not-clamped`, `transition/seek-past-end-not-clamped` |
| large values | `position/epoch-crosses-2^31`, `-2^32`, `-at-max-safe-integer`, `transition/pause-at-max-safe-epoch` |
| play / pause / seek | `transition/play-*`, `transition/pause-*`, `transition/seek-*` |
| track change, skip, advance | `transition/change-track-*` |
| stop | `transition/stop-*` |
| version | every transition case; `transition/version-crosses-u32-max`, `transition/version-reaches-max-safe-integer`; every `*-is-noop` |

To add a case, append it with a new unique `name`, work out the expected value by hand from the rules above (never by running an implementation), and run both suites.
