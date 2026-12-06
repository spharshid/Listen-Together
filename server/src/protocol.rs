//! The wire protocol: every type the client and server exchange (TDD §6).
//!
//! Defined once, here, as serde types deriving [`ts_rs::TS`]. The `export_protocol`
//! test writes them all to `web/src/protocol.gen.ts`, which is committed; CI fails
//! when regenerating it produces a diff, so a renamed field breaks the client's
//! typecheck in the same commit.
//!
//! Phase 0 carries placeholders only. Phase 1 adds the first real events
//! (`room:create`, `room:join`, `time:sync`, `playback:*`, …; plan §4.1).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub use crate::clock::{PlaybackStatus, RoomPlaybackState, SourceId};

/// Socket.IO event names, server → client.
pub mod events {
    /// Payload: [`super::ServerHello`]. Sent once, on connect.
    pub const SERVER_HELLO: &str = "server:hello";
}

/// Sent on every new socket connection (event `server:hello`). Its timestamp is
/// the first sample for clock-offset estimation (TDD §3.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ServerHello {
    /// The server's wall clock (epoch ms) when the hello was sent.
    pub server_time_ms: i64,
    /// The server's version.
    pub version: String,
}

/// Overall health, and the database's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum HealthStatus {
    Ok,
    Error,
}

/// Which content sources this server has configured. A disabled source is not
/// an error: optional features degrade (NFR-15.11 AC4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SourcesHealth {
    pub library: bool,
    pub youtube: bool,
}

/// `GET /api/health`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub status: HealthStatus,
    pub version: String,
    pub database: HealthStatus,
    pub sources: SourcesHealth,
}

/// The body of every JSON error from `/api/*`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ApiError {
    /// Stable, machine-readable reason, e.g. `"notFound"`.
    pub error: String,
}

/// Header of the generated TypeScript file.
const TS_HEADER: &str = "\
// GENERATED — do not edit; run `cargo test -p listen-together export_protocol`.
//
// Source: server/src/protocol.rs, via ts-rs. Rust `i64` is emitted as `number`:
// every value the protocol carries stays within Number.MAX_SAFE_INTEGER
// (fixtures/README.md, R4).
";

/// One exported declaration: JSDoc (if any) followed by `export type …`.
fn declaration<T: TS>(cfg: &ts_rs::Config) -> (String, String) {
    let mut text = T::docs().unwrap_or_default();
    text.push_str("export ");
    text.push_str(&T::decl(cfg));
    (T::ident(cfg), text)
}

/// Every exported type, rendered as one TypeScript module.
///
/// ts-rs writes one file per type by default; this collects them into a single
/// file instead, sorted by name so the output is deterministic. All types live
/// in one module, so no imports are needed.
pub fn typescript_bindings() -> String {
    // `number`, not the default `bigint`: the client does arithmetic on these
    // with plain numbers (web/src/sync/positionAt.ts).
    let cfg = ts_rs::Config::new().with_large_int("number");

    let mut decls = vec![
        declaration::<ApiError>(&cfg),
        declaration::<HealthResponse>(&cfg),
        declaration::<HealthStatus>(&cfg),
        declaration::<PlaybackStatus>(&cfg),
        declaration::<RoomPlaybackState>(&cfg),
        declaration::<ServerHello>(&cfg),
        declaration::<SourceId>(&cfg),
        declaration::<SourcesHealth>(&cfg),
    ];
    decls.sort_by(|a, b| a.0.cmp(&b.0));

    let mut out = String::from(TS_HEADER);
    for (_, text) in decls {
        out.push('\n');
        // ts-rs leaves trailing spaces after `{`; strip them so the committed
        // file is clean under `git diff --check` and .editorconfig.
        for line in text.trim_end().lines() {
            out.push_str(line.trim_end());
            out.push('\n');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// Regenerates `web/src/protocol.gen.ts`. CI runs this and fails on a diff.
    #[test]
    fn export_protocol() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../web/src/protocol.gen.ts");
        let generated = typescript_bindings();
        let current = std::fs::read_to_string(&path).unwrap_or_default();
        // Only write on change, so the Vite dev server is not needlessly reloaded.
        if current != generated {
            std::fs::write(&path, &generated)
                .unwrap_or_else(|e| panic!("cannot write {}: {e}", path.display()));
        }
    }

    #[test]
    fn bindings_use_number_for_i64() {
        let ts = typescript_bindings();
        assert!(!ts.contains("bigint"), "i64 must map to number:\n{ts}");
        assert!(ts.contains("startedAtEpochMs: number"), "{ts}");
        assert!(ts.contains("serverTimeMs: number"), "{ts}");
    }

    #[test]
    fn hello_serialises_camel_case() {
        let hello = ServerHello {
            server_time_ms: 1_765_000_000_000,
            version: "0.1.0".into(),
        };
        assert_eq!(
            serde_json::to_value(&hello).unwrap(),
            serde_json::json!({"serverTimeMs": 1_765_000_000_000_i64, "version": "0.1.0"})
        );
    }
}
