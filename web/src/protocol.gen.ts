// GENERATED — do not edit; run `cargo test -p listen-together export_protocol`.
//
// Source: server/src/protocol.rs, via ts-rs. Rust `i64` is emitted as `number`:
// every value the protocol carries stays within Number.MAX_SAFE_INTEGER
// (fixtures/README.md, R4).

/**
 * The body of every JSON error from `/api/*`.
 */
export type ApiError = {
/**
 * Stable, machine-readable reason, e.g. `"notFound"`.
 */
error: string, };

/**
 * `GET /api/health`.
 */
export type HealthResponse = { status: HealthStatus, version: string, database: HealthStatus, sources: SourcesHealth, };

/**
 * Overall health, and the database's.
 */
export type HealthStatus = "ok" | "error";

export type PlaybackStatus = "playing" | "paused" | "idle";

/**
 * The room holds a clock, not a position. Position is derived, never
 * transmitted: the position at any instant is `position_at(state, now)`.
 */
export type RoomPlaybackState = {
/**
 * `null` exactly when `status` is `"idle"`.
 */
trackId: string | null,
/**
 * Source of the current track. Kept when the room goes idle.
 */
sourceId: SourceId, status: PlaybackStatus,
/**
 * Server wall clock (epoch ms) at the last anchor, when the room was at `offsetMs`.
 */
startedAtEpochMs: number,
/**
 * Track position (ms) at `startedAtEpochMs`. May be negative: a scheduled lead-in.
 */
offsetMs: number,
/**
 * Track position (ms) reported while not playing.
 */
pausedPositionMs: number,
/**
 * Monotonic. +1 on every effective transition; unchanged on a no-op.
 */
version: number, };

/**
 * Sent on every new socket connection (event `server:hello`). Its timestamp is
 * the first sample for clock-offset estimation (TDD §3.2).
 */
export type ServerHello = {
/**
 * The server's wall clock (epoch ms) when the hello was sent.
 */
serverTimeMs: number,
/**
 * The server's version.
 */
version: string, };

/**
 * Where the current track comes from. Capability follows the source (I4).
 */
export type SourceId = "youtube" | "library";

/**
 * Which content sources this server has configured. A disabled source is not
 * an error: optional features degrade (NFR-15.11 AC4).
 */
export type SourcesHealth = { library: boolean, youtube: boolean, };
