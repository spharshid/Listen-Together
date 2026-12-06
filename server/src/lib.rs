//! Listen Together — the whole backend as one process (TDD §1).
//!
//! Axum serves HTTP and the embedded client, socketioxide carries the realtime
//! protocol, and sqlx owns one SQLite file. Nothing here talks to an external
//! service, and nothing optional is required to start (NFR-15.11).

pub mod clock;
pub mod config;
pub mod gateway;
pub mod protocol;
pub mod store;
pub mod web;

/// The server's version, reported by `/api/health` and the socket hello.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// The server's wall clock in epoch milliseconds: the time base of every
/// `RoomPlaybackState` (TDD §3.1) and of clock-offset estimation (§3.2).
pub fn now_ms() -> i64 {
    let elapsed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX)
}
