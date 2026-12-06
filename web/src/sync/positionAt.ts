/**
 * The room's virtual clock: TDD §3.1, the authority's arithmetic.
 *
 * This is the one piece of logic that exists in both languages (TDD §3.6). The
 * Rust twin is `server/src/clock.rs`. Both are pinned by the golden vectors in
 * `fixtures/sync-vectors.json`, and `fixtures/README.md` specifies the rules.
 * Change neither without changing the vectors.
 *
 * Pure functions only. No `Date.now()`: the caller passes `nowMs`, which on the
 * client is `serverNow()` from the clock estimator (§3.2). A client never applies
 * a transition to move room state (invariant I1). `applyTransition` is here so
 * the client can reason about state and so both suites run the same vectors.
 *
 * The state types are generated from Rust (`server/src/clock.rs`) by ts-rs, so
 * the two languages cannot disagree on shape; the vectors pin the behaviour.
 */

import type { PlaybackStatus, RoomPlaybackState, SourceId } from '../protocol.gen'

export type { PlaybackStatus, RoomPlaybackState, SourceId }

export type PlaybackEvent =
  | { type: 'play'; nowMs: number }
  | { type: 'pause'; nowMs: number }
  | { type: 'seek'; nowMs: number; positionMs: number }
  | {
      type: 'changeTrack'
      nowMs: number
      trackId: string
      sourceId: SourceId
      autoplay: boolean
    }
  | { type: 'stop'; nowMs: number }

/**
 * Where the room is at `nowMs`, in track milliseconds.
 *
 * Exactly the §3.1 formula. It deliberately does NOT clamp:
 * - The result may be negative when `nowMs` is before `startedAtEpochMs` (clock
 *   skew, or a scheduled lead-in with a negative `offsetMs`). It means "starts
 *   in |result| ms".
 * - The result may exceed the track's duration. The clock has no duration; the
 *   server's advance moves the room on, and an adapter clamps to its media.
 */
export function positionAt(state: RoomPlaybackState, nowMs: number): number {
  return state.status === 'playing'
    ? state.offsetMs + (nowMs - state.startedAtEpochMs)
    : state.pausedPositionMs
}

/** Positions written into state by a transition are never negative. */
const clampStored = (ms: number): number => (ms < 0 ? 0 : ms)

/**
 * Applies one transition. Pure: returns a new state, or the same object when the
 * event is a no-op. A no-op has no version bump and is not broadcast.
 *
 * Every effective transition re-anchors the clock at the event's `nowMs`:
 * `startedAtEpochMs = nowMs` and `offsetMs = pausedPositionMs = p`, where p is
 * the position at that instant, clamped to >= 0. Then `version + 1`.
 *
 * | event       | idle       | paused                | playing               |
 * | ----------- | ---------- | --------------------- | --------------------- |
 * | play        | no-op      | playing, p = paused   | no-op                 |
 * | pause       | no-op      | no-op                 | paused, p = positionAt|
 * | seek        | no-op      | paused,  p = target   | playing, p = target   |
 * | changeTrack | new track, p = 0, playing if autoplay else paused            |
 * | stop        | no-op      | idle, trackId null, p = 0 (sourceId kept)     |
 */
export function applyTransition(
  state: RoomPlaybackState,
  event: PlaybackEvent,
): RoomPlaybackState {
  const anchor = (
    status: PlaybackStatus,
    positionMs: number,
    patch: Partial<Pick<RoomPlaybackState, 'trackId' | 'sourceId'>> = {},
  ): RoomPlaybackState => {
    const p = clampStored(positionMs)
    return {
      ...state,
      ...patch,
      status,
      startedAtEpochMs: event.nowMs,
      offsetMs: p,
      pausedPositionMs: p,
      version: state.version + 1,
    }
  }

  switch (event.type) {
    case 'play':
      return state.status === 'paused' ? anchor('playing', state.pausedPositionMs) : state

    case 'pause':
      return state.status === 'playing'
        ? anchor('paused', positionAt(state, event.nowMs))
        : state

    case 'seek':
      return state.status === 'idle' ? state : anchor(state.status, event.positionMs)

    case 'changeTrack':
      return anchor(event.autoplay ? 'playing' : 'paused', 0, {
        trackId: event.trackId,
        sourceId: event.sourceId,
      })

    case 'stop':
      return state.status === 'idle' ? state : anchor('idle', 0, { trackId: null })
  }
}
