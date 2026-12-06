-- 0001_init.sql — the whole TDD §2.2 schema.
--
-- Applied by `sqlx::migrate!`, which embeds server/migrations/ into the binary.
-- The whole schema lands now, including tables later phases use (plan §3.1 A6).
--
-- Conventions (TDD §2.2):
--   * Timestamps are INTEGER epoch milliseconds, never text.
--   * IDs are UUIDv7 TEXT, generated server-side.
--   * Every table is STRICT (needs SQLite >= 3.37; the bundled libsqlite3-sys is newer).
--   * Every enum-like column carries a CHECK constraint.
--
-- Connection PRAGMAs are NOT set here. They are per-connection, and a migration
-- runs once on one connection, so the pool's SqliteConnectOptions sets them:
--   foreign_keys = ON      -- .foreign_keys(true). REQUIRED: SQLite defaults it OFF,
--                          -- and without it none of the cascades below fire (§2.2.2)
--   journal_mode = WAL     -- .journal_mode(SqliteJournalMode::Wal)
--   busy_timeout = 5000    -- .busy_timeout(Duration::from_millis(5000))
--   synchronous  = NORMAL  -- .synchronous(SqliteSynchronous::Normal); safe under WAL
--
-- Foreign keys: solid lines in the §2.2.1 ER diagram are enforced here. Columns
-- marked "soft ref" are held by ID with NO constraint, on purpose. §2.2.2 explains
-- why. In short:
--   * `tracks` has no incoming FK at all. It is a metadata cache, not a system of
--     record, and constraining it would turn a cache into a dependency.
--   * `session_tracks` snapshots track metadata instead of joining, so a cache
--     eviction cannot rewrite history (FR-12.3).
--   * `reports` deliberately outlives its room, so deleting a room cannot destroy
--     the evidence (FR-13.3).
--   * Device references (bans, comment authorship) are unconstrained, so a device
--     row disappearing cannot silently lift a ban or orphan-delete a comment.
--
-- Deletion paths (§2.2.2):
--   users     -> favourites, playlists -> playlist_tracks;
--                devices.user_id and rooms.owner_user_id SET NULL   (FR-4.6, NFR-15.6)
--   rooms     -> sessions -> session_tracks, timestamped_comments; room_bans  (FR-12.3 AC3)
--   sessions  -> session_tracks, timestamped_comments               (FR-12.3 AC3)
--                + room_bans for that session, deleted by the application in
--                  the same transaction (no FK; §2.2.2)
--   playlists -> playlist_tracks

CREATE TABLE users (
  id             TEXT    PRIMARY KEY,
  email          TEXT    NOT NULL UNIQUE,
  password_hash  TEXT,
  display_name   TEXT    NOT NULL,
  profile_image  TEXT,                       -- registered users only
  created_at     INTEGER NOT NULL            -- no deleted_at: account deletion is a hard
                                             -- DELETE whose cascades are the guarantee (FR-4.6, §2.2)
) STRICT;

-- Guest identity — device-local, per FR-4.1.
CREATE TABLE devices (
  id           TEXT    PRIMARY KEY,
  token_hash   TEXT    NOT NULL UNIQUE,      -- bearer token in localStorage
  display_name TEXT    NOT NULL,
  user_id      TEXT    REFERENCES users(id) ON DELETE SET NULL,
                                             -- set on guest→account upgrade (FR-4.6)
  last_seen_at INTEGER NOT NULL,
  created_at   INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_devices_user ON devices(user_id);

CREATE TABLE rooms (
  id                 TEXT    PRIMARY KEY,
  slug               TEXT    NOT NULL UNIQUE,   -- 128-bit random; FR-3.2
  short_code         TEXT    NOT NULL UNIQUE,   -- base32, ambiguous glyphs removed
  link_version       INTEGER NOT NULL DEFAULT 1,-- FR-3.2 regeneration
  name               TEXT    NOT NULL,
  kind               TEXT    NOT NULL DEFAULT 'TEMPORARY'
                     CHECK (kind IN ('TEMPORARY','PERSISTENT')),
  visibility         TEXT    NOT NULL DEFAULT 'PRIVATE'
                     CHECK (visibility IN ('PRIVATE','LOCAL','PUBLIC')),
  access_mode        TEXT    NOT NULL DEFAULT 'OPEN'
                     CHECK (access_mode IN ('OPEN','APPROVAL','LOCKED')),
  passcode_hash      TEXT,
  max_participants   INTEGER,                   -- FR-3.8
  playback_mode      TEXT    NOT NULL DEFAULT 'HOST'
                     CHECK (playback_mode IN ('HOST','DEMOCRATIC')),   -- FR-5.4
  allow_guest_queue  INTEGER NOT NULL DEFAULT 1 CHECK (allow_guest_queue IN (0,1)),
  allow_skip_vote    INTEGER NOT NULL DEFAULT 1 CHECK (allow_skip_vote  IN (0,1)),
  auto_continue      INTEGER NOT NULL DEFAULT 1 CHECK (auto_continue    IN (0,1)),
  local_discoverable INTEGER NOT NULL DEFAULT 0 CHECK (local_discoverable IN (0,1)),
  vibe               TEXT,                      -- FR-10.4
  theme              TEXT    NOT NULL DEFAULT 'default',
  hide_vibe_badge    INTEGER NOT NULL DEFAULT 0 CHECK (hide_vibe_badge IN (0,1)),
  -- FR-3.10: required for PERSISTENT rooms, but enforced by the application, not
  -- a CHECK. ON DELETE SET NULL must be able to null it when the owner deletes
  -- their account, and a CHECK would make that delete fail.
  owner_user_id      TEXT    REFERENCES users(id) ON DELETE SET NULL,
  created_at         INTEGER NOT NULL,
  last_active_at     INTEGER NOT NULL,
  dissolved_at       INTEGER
) STRICT;
CREATE INDEX idx_rooms_directory ON rooms(visibility, last_active_at);

CREATE TABLE sessions (
  id                TEXT    PRIMARY KEY,
  room_id           TEXT    NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  started_at        INTEGER NOT NULL,
  ended_at          INTEGER,
  peak_participants INTEGER NOT NULL DEFAULT 0,
  vibe_badge        TEXT                        -- FR-12.5
) STRICT;
CREATE INDEX idx_sessions_room ON sessions(room_id, started_at);

-- FR-12.3 room history accumulates here as the session runs.
-- Track metadata is SNAPSHOTTED, not only referenced: FR-12.3 wants a record of
-- what was played, so a later retitle or takedown must not rewrite history.
CREATE TABLE session_tracks (
  id                 TEXT    PRIMARY KEY,
  session_id         TEXT    NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  track_id           TEXT    NOT NULL,         -- soft ref: weak hint for re-resolution (§2.2.2)
  ordinal            INTEGER NOT NULL,
  added_by_device_id TEXT,                     -- soft ref: devices (§2.2.2)
  added_by_name      TEXT    NOT NULL,         -- snapshot; exposes no persistent guest identity
  origin             TEXT    NOT NULL DEFAULT 'HUMAN'
                     CHECK (origin IN ('HUMAN','AUTO_DJ','AUTO_CONTINUE','RADIO')),

  source_id          TEXT    NOT NULL          -- snapshot
                     CHECK (source_id IN ('youtube','library')),
  title              TEXT    NOT NULL,
  artist             TEXT,
  duration_ms        INTEGER NOT NULL,
  thumbnail_url      TEXT,

  played_at          INTEGER,
  ended_at           INTEGER,
  skipped            INTEGER NOT NULL DEFAULT 0 CHECK (skipped IN (0,1))
                                               -- recorded, not omitted — FR-12.3
) STRICT;
CREATE INDEX idx_session_tracks ON session_tracks(session_id, ordinal);

-- Source-neutral track record and metadata cache. NFR-15.10.
-- No table holds a foreign key to this one: it is a cache (§2.2.2).
CREATE TABLE tracks (
  id              TEXT    PRIMARY KEY,
  source_id       TEXT    NOT NULL             -- 'youtube' | 'library'
                  CHECK (source_id IN ('youtube','library')),
  external_id     TEXT    NOT NULL,
  title           TEXT    NOT NULL,
  artist          TEXT,
  duration_ms     INTEGER NOT NULL,
  thumbnail_url   TEXT,
  stream_path     TEXT,                        -- library only; youtube plays by id
  attribution     TEXT,                        -- NFR-15.12 AC2
  playable        INTEGER NOT NULL DEFAULT 1 CHECK (playable IN (0,1)),  -- FR-6.2
  blocked_regions TEXT    NOT NULL DEFAULT '', -- CSV — SQLite has no array type
  bpm             INTEGER,                     -- FR-7.4 / FR-10.2
  tags            TEXT    NOT NULL DEFAULT '', -- CSV — FR-12.5 / FR-9.4
  fetched_at      INTEGER NOT NULL,
  UNIQUE (source_id, external_id)
) STRICT;
CREATE INDEX idx_tracks_source ON tracks(source_id);

-- The quota saver (§8.2). Permanent; never expires.
CREATE TABLE track_resolutions (
  normalized_artist TEXT    NOT NULL,
  normalized_title  TEXT    NOT NULL,
  track_id          TEXT    NOT NULL,     -- soft ref: tracks is a cache (§2.2.2)
  confidence        REAL    NOT NULL DEFAULT 1.0,
  created_at        INTEGER NOT NULL,
  PRIMARY KEY (normalized_artist, normalized_title)
) STRICT, WITHOUT ROWID;

CREATE TABLE favourites (
  id         TEXT    PRIMARY KEY,
  user_id    TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  track_id   TEXT    NOT NULL,            -- soft ref: tracks is a cache (§2.2.2)
  room_name  TEXT,                             -- FR-12.2: preserve discovery context
  session_id TEXT,                             -- soft ref: context only, survives session delete
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, track_id)
) STRICT;

CREATE TABLE playlists (
  id              TEXT    PRIMARY KEY,
  user_id         TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name            TEXT    NOT NULL,
  from_session_id TEXT,                        -- soft ref: sessions (§2.2.1 "seeded from")
  created_at      INTEGER NOT NULL
) STRICT;

CREATE TABLE playlist_tracks (
  id          TEXT    PRIMARY KEY,
  playlist_id TEXT    NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  track_id    TEXT    NOT NULL,           -- soft ref: tracks is a cache (§2.2.2)
  ordinal     INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_playlist_tracks ON playlist_tracks(playlist_id, ordinal);

-- FR-7.6 — persists with the session, unlike chat.
CREATE TABLE timestamped_comments (
  id          TEXT    PRIMARY KEY,
  session_id  TEXT    NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  track_id    TEXT    NOT NULL,                -- soft ref: tracks is a cache (§2.2.2)
  position_ms INTEGER NOT NULL,                -- room reference position — FR-7.6
  device_id   TEXT,                            -- soft ref: authorship survives device loss (§2.2.2)
  author_name TEXT    NOT NULL,
  body        TEXT    NOT NULL,
  created_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_comments ON timestamped_comments(session_id, track_id, position_ms);

CREATE TABLE room_bans (
  id         TEXT    PRIMARY KEY,
  room_id    TEXT    NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  device_id  TEXT    NOT NULL,                 -- soft ref: a vanished device must not lift a ban (§2.2.2)
  session_id TEXT,                             -- NULL ⇒ applies to the persistent room; soft ref:
                                               -- the app deletes scoped bans with their session (§2.2.2)
  created_at INTEGER NOT NULL,
  UNIQUE (room_id, device_id, session_id)
) STRICT;
-- TDD §2.2: SQLite treats NULLs as distinct in UNIQUE, so the constraint
-- above does not stop duplicate persistent-room bans (session_id IS NULL). This
-- partial index closes that gap.
CREATE UNIQUE INDEX uq_room_bans_persistent
  ON room_bans(room_id, device_id) WHERE session_id IS NULL;

CREATE TABLE reports (
  id                 TEXT    PRIMARY KEY,
  room_id            TEXT    NOT NULL,         -- soft ref: outlives its room (§2.2.2, FR-13.3)
  session_id         TEXT,                     -- soft ref
  target_type        TEXT    NOT NULL
                     CHECK (target_type IN ('MESSAGE','TRACK','PARTICIPANT','ROOM')),
  target_ref         TEXT    NOT NULL,
  target_snapshot    TEXT    NOT NULL,         -- JSON — content is ephemeral, capture now
  category           TEXT    NOT NULL,
  note               TEXT,
  reporter_device_id TEXT    NOT NULL,         -- soft ref: devices
  status             TEXT    NOT NULL DEFAULT 'OPEN'
                     CHECK (status IN ('OPEN','REVIEWING','ACTIONED','DISMISSED')),
  created_at         INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_reports_queue ON reports(status, created_at);
CREATE INDEX idx_reports_room  ON reports(room_id);   -- FR-13.3 repeat reports
