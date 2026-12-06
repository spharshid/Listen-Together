//! The room's virtual clock: TDD §3.1, the authority's arithmetic.
//!
//! This is the one piece of logic that exists in both languages (TDD §3.6). The
//! TypeScript twin is `web/src/sync/positionAt.ts`. Both are pinned by the golden
//! vectors in `fixtures/sync-vectors.json`, and `fixtures/README.md` is the
//! normative specification. Change neither without changing the vectors first.
//!
//! Pure functions only (README R5): nothing here reads a clock. The caller
//! passes `now_ms`, which on the server is [`crate::now_ms`]. Only the server
//! applies transitions to real room state (invariant I1).
//!
//! Every quantity is an `i64` count of milliseconds (README R4). Positions may
//! be negative, so no unsigned type is used anywhere.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Where the current track comes from. Capability follows the source (I4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum SourceId {
    Youtube,
    Library,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum PlaybackStatus {
    Playing,
    Paused,
    Idle,
}

/// The room holds a clock, not a position. Position is derived, never
/// transmitted: the position at any instant is `position_at(state, now)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoomPlaybackState {
    /// `null` exactly when `status` is `"idle"`.
    pub track_id: Option<String>,
    /// Source of the current track. Kept when the room goes idle.
    pub source_id: SourceId,
    pub status: PlaybackStatus,
    /// Server wall clock (epoch ms) at the last anchor, when the room was at `offsetMs`.
    pub started_at_epoch_ms: i64,
    /// Track position (ms) at `startedAtEpochMs`. May be negative: a scheduled lead-in.
    pub offset_ms: i64,
    /// Track position (ms) reported while not playing.
    pub paused_position_ms: i64,
    /// Monotonic. +1 on every effective transition; unchanged on a no-op.
    pub version: i64,
}

impl RoomPlaybackState {
    /// A fresh room: idle, nothing loaded, version 0.
    pub fn idle(source_id: SourceId) -> Self {
        Self {
            track_id: None,
            source_id,
            status: PlaybackStatus::Idle,
            started_at_epoch_ms: 0,
            offset_ms: 0,
            paused_position_ms: 0,
            version: 0,
        }
    }
}

/// A transition the server applies to a room's clock. Every event carries
/// `now_ms`: the server's wall clock when it applies the event.
///
/// This is the clock's input, not a wire event: clients send intents
/// (`playback:play`, …) and the server stamps the time (TDD §6.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum PlaybackEvent {
    Play {
        now_ms: i64,
    },
    Pause {
        now_ms: i64,
    },
    Seek {
        now_ms: i64,
        position_ms: i64,
    },
    /// Skip, natural advance and the first load. Which track comes next is
    /// queue logic; the clock only learns the result.
    ChangeTrack {
        now_ms: i64,
        track_id: String,
        source_id: SourceId,
        autoplay: bool,
    },
    /// The queue is exhausted.
    Stop {
        now_ms: i64,
    },
}

impl PlaybackEvent {
    pub fn now_ms(&self) -> i64 {
        match *self {
            Self::Play { now_ms }
            | Self::Pause { now_ms }
            | Self::Seek { now_ms, .. }
            | Self::ChangeTrack { now_ms, .. }
            | Self::Stop { now_ms } => now_ms,
        }
    }
}

/// Where the room is at `now_ms`, in track milliseconds (README R1).
///
/// Exactly the §3.1 formula, and deliberately unclamped in both directions:
/// a negative result means "starts in |result| ms" (clock skew, or a lead-in
/// with a negative `offset_ms`); a result past the track's end is reported as
/// is, because the clock has no duration and each adapter clamps to its media.
pub fn position_at(state: &RoomPlaybackState, now_ms: i64) -> i64 {
    match state.status {
        PlaybackStatus::Playing => state.offset_ms + (now_ms - state.started_at_epoch_ms),
        PlaybackStatus::Paused | PlaybackStatus::Idle => state.paused_position_ms,
    }
}

/// Applies one transition and returns the resulting state (README R2, R3).
///
/// A no-op returns the state unchanged, version included; compare `version` to
/// tell whether anything happened (and so whether to broadcast — §3.1).
///
/// Every effective transition re-anchors the clock at the event's `now_ms`:
/// `started_at_epoch_ms = now_ms`, `offset_ms = paused_position_ms = max(0, p)`,
/// then `version + 1`.
///
/// | event       | idle  | paused              | playing                |
/// | ----------- | ----- | ------------------- | ---------------------- |
/// | play        | no-op | playing, p = paused | no-op                  |
/// | pause       | no-op | no-op               | paused, p = position_at|
/// | seek        | no-op | paused, p = target  | playing, p = target    |
/// | changeTrack | new track, p = 0, playing if autoplay else paused     |
/// | stop        | no-op | idle, track_id = None, p = 0 (source kept)   |
pub fn apply_transition(state: &RoomPlaybackState, event: &PlaybackEvent) -> RoomPlaybackState {
    use PlaybackStatus::{Idle, Paused, Playing};

    let now_ms = event.now_ms();
    let anchor = |status: PlaybackStatus, position_ms: i64| {
        let p = position_ms.max(0);
        RoomPlaybackState {
            status,
            started_at_epoch_ms: now_ms,
            offset_ms: p,
            paused_position_ms: p,
            version: state.version + 1,
            ..state.clone()
        }
    };

    match (event, state.status) {
        (PlaybackEvent::Play { .. }, Paused) => anchor(Playing, state.paused_position_ms),
        (PlaybackEvent::Pause { .. }, Playing) => anchor(Paused, position_at(state, now_ms)),
        (PlaybackEvent::Seek { position_ms, .. }, Paused | Playing) => {
            anchor(state.status, *position_ms)
        }
        (
            PlaybackEvent::ChangeTrack {
                track_id,
                source_id,
                autoplay,
                ..
            },
            _,
        ) => RoomPlaybackState {
            track_id: Some(track_id.clone()),
            source_id: *source_id,
            ..anchor(if *autoplay { Playing } else { Paused }, 0)
        },
        (PlaybackEvent::Stop { .. }, Paused | Playing) => RoomPlaybackState {
            track_id: None,
            ..anchor(Idle, 0)
        },
        // play while idle/playing, pause while idle/paused, seek/stop while idle.
        _ => state.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::path::PathBuf;

    #[derive(Deserialize)]
    struct VectorFile {
        version: i64,
        cases: Vec<Case>,
    }

    #[derive(Deserialize)]
    #[serde(
        tag = "kind",
        rename_all = "lowercase",
        rename_all_fields = "camelCase"
    )]
    enum Case {
        Position {
            name: String,
            state: RoomPlaybackState,
            now_ms: i64,
            expected_position_ms: i64,
        },
        Transition {
            name: String,
            state: RoomPlaybackState,
            event: PlaybackEvent,
            expected_state: RoomPlaybackState,
        },
    }

    impl Case {
        fn name(&self) -> &str {
            match self {
                Case::Position { name, .. } | Case::Transition { name, .. } => name,
            }
        }
    }

    fn load_vectors() -> VectorFile {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures/sync-vectors.json");
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("cannot read {}: {e}", path.display()));
        serde_json::from_str(&text)
            .unwrap_or_else(|e| panic!("cannot parse {}: {e}", path.display()))
    }

    /// TDD §3.6: every case in the shared vectors, the same file the TypeScript
    /// suite runs. Reports every failing case, not just the first.
    #[test]
    fn sync_vectors_all_pass() {
        let vectors = load_vectors();
        assert_eq!(vectors.version, 1, "unknown sync-vectors format version");
        assert!(!vectors.cases.is_empty(), "sync-vectors.json has no cases");

        let mut names = HashSet::new();
        let mut failures = Vec::new();
        let (mut positions, mut transitions) = (0, 0);

        for case in &vectors.cases {
            assert!(
                names.insert(case.name()),
                "duplicate case name {}",
                case.name()
            );
            match case {
                Case::Position {
                    name,
                    state,
                    now_ms,
                    expected_position_ms,
                } => {
                    positions += 1;
                    let got = position_at(state, *now_ms);
                    if got != *expected_position_ms {
                        failures.push(format!(
                            "{name}: expected {expected_position_ms}, got {got}"
                        ));
                    }
                }
                Case::Transition {
                    name,
                    state,
                    event,
                    expected_state,
                } => {
                    transitions += 1;
                    let before = state.clone();
                    let got = apply_transition(state, event);
                    assert_eq!(*state, before, "{name}: input state was mutated");
                    if got != *expected_state {
                        failures.push(format!(
                            "{name}:\n  expected {expected_state:?}\n  got      {got:?}"
                        ));
                    }
                    // R3: +1 if the state changed, 0 if it did not.
                    let bump = expected_state.version - state.version;
                    let changed = expected_state != state;
                    if bump != i64::from(changed) {
                        failures.push(format!(
                            "{name}: vector breaks R3 (changed = {changed}, version bump = {bump})"
                        ));
                    }
                }
            }
        }

        assert!(
            positions > 0 && transitions > 0,
            "both case kinds must be present"
        );
        assert!(
            failures.is_empty(),
            "{} of {} sync vectors failed:\n{}",
            failures.len(),
            vectors.cases.len(),
            failures.join("\n")
        );
    }

    #[test]
    fn state_is_camel_case_on_the_wire() {
        let state = RoomPlaybackState::idle(SourceId::Library);
        let json = serde_json::to_value(&state).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "trackId": null, "sourceId": "library", "status": "idle",
                "startedAtEpochMs": 0, "offsetMs": 0, "pausedPositionMs": 0, "version": 0
            })
        );
    }

    #[test]
    fn unknown_fields_are_rejected() {
        let bad = r#"{"trackId":null,"sourceId":"youtube","status":"idle","startedAtEpochMs":0,
                      "offsetMs":0,"pausedPositionMs":0,"version":0,"positionMs":5}"#;
        assert!(serde_json::from_str::<RoomPlaybackState>(bad).is_err());
        let bad_event = r#"{"type":"play","nowMs":1,"positionMs":5}"#;
        assert!(serde_json::from_str::<PlaybackEvent>(bad_event).is_err());
    }
}
