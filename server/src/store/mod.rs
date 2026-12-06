//! Durable state: one SQLite file (TDD §2.2), migrations embedded at compile time.
//!
//! The connection PRAGMAs are set on the pool, not in a migration, because they
//! are per-connection and a migration runs once on one connection
//! (`migrations/0001_init.sql` header). `foreign_keys` is the load-bearing one:
//! SQLite defaults it OFF, and without it none of the §2.2.2 cascades fire.

use std::path::Path;
use std::str::FromStr;
use std::time::Duration;

use sqlx::SqlitePool;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};

/// Applied by [`Store::open`]; `server/migrations/` is baked into the binary.
pub static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./migrations");

#[derive(Debug)]
pub enum StoreError {
    /// The database's parent directory could not be created.
    CreateDir(std::io::Error),
    Connect(sqlx::Error),
    Migrate(sqlx::migrate::MigrateError),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::CreateDir(e) => write!(f, "cannot create the database directory: {e}"),
            Self::Connect(e) => write!(f, "cannot open the database: {e}"),
            Self::Migrate(e) => write!(f, "cannot apply database migrations: {e}"),
        }
    }
}

impl std::error::Error for StoreError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::CreateDir(e) => Some(e),
            Self::Connect(e) => Some(e),
            Self::Migrate(e) => Some(e),
        }
    }
}

#[derive(Clone, Debug)]
pub struct Store {
    pool: SqlitePool,
}

impl Store {
    /// Opens (creating if missing) the database at `database_url` and brings
    /// its schema up to date.
    ///
    /// `database_url` is a plain file path (`data/listen-together.db`, the
    /// default) or a `sqlite:` URL (`sqlite://data/x.db`, `sqlite::memory:`).
    pub async fn open(database_url: &str) -> Result<Self, StoreError> {
        let base = if database_url.starts_with("sqlite:") {
            SqliteConnectOptions::from_str(database_url).map_err(StoreError::Connect)?
        } else {
            SqliteConnectOptions::new().filename(database_url)
        };
        let options = base
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal)
            .busy_timeout(Duration::from_millis(5000));

        create_parent_dir(options.get_filename())?;

        let pool = SqlitePoolOptions::new()
            .max_connections(8)
            .connect_with(options)
            .await
            .map_err(StoreError::Connect)?;
        MIGRATOR.run(&pool).await.map_err(StoreError::Migrate)?;
        Ok(Self { pool })
    }

    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    /// True when the database answers a trivial query. Used by `/api/health`.
    pub async fn is_healthy(&self) -> bool {
        sqlx::query("SELECT 1").execute(&self.pool).await.is_ok()
    }

    /// Closes every pooled connection, checkpointing the WAL.
    pub async fn close(&self) {
        self.pool.close().await;
    }
}

fn create_parent_dir(file: &Path) -> Result<(), StoreError> {
    if file.as_os_str().to_string_lossy().contains(":memory:") {
        return Ok(());
    }
    match file.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => {
            std::fs::create_dir_all(dir).map_err(StoreError::CreateDir)
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// A fresh database file under the OS temp dir, removed on drop.
    struct TempDb(PathBuf);

    impl TempDb {
        fn new(tag: &str) -> Self {
            let unique = format!(
                "listen-together-test-{tag}-{}-{}",
                std::process::id(),
                crate::now_ms()
            );
            Self(
                std::env::temp_dir()
                    .join(unique)
                    .join("nested")
                    .join("test.db"),
            )
        }
    }

    impl Drop for TempDb {
        fn drop(&mut self) {
            if let Some(root) = self.0.parent().and_then(Path::parent) {
                let _ = std::fs::remove_dir_all(root);
            }
        }
    }

    const TABLES: [&str; 14] = [
        "devices",
        "favourites",
        "playlist_tracks",
        "playlists",
        "reports",
        "room_bans",
        "rooms",
        "session_tracks",
        "sessions",
        "timestamped_comments",
        "track_resolutions",
        "tracks",
        "users",
        "_sqlx_migrations",
    ];

    #[tokio::test]
    async fn open_creates_directory_database_and_whole_schema() {
        let db = TempDb::new("schema");
        let store = Store::open(db.0.to_str().unwrap()).await.unwrap();
        assert!(db.0.exists());

        let mut names: Vec<String> = sqlx::query_scalar(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        )
        .fetch_all(store.pool())
        .await
        .unwrap();
        names.sort();
        let mut expected: Vec<String> = TABLES.iter().map(|t| (*t).to_owned()).collect();
        expected.sort();
        assert_eq!(names, expected);
        assert!(store.is_healthy().await);
        store.close().await;

        // Reopening an up-to-date database is a no-op, not an error.
        let again = Store::open(db.0.to_str().unwrap()).await.unwrap();
        again.close().await;
    }

    #[tokio::test]
    async fn every_connection_has_the_required_pragmas() {
        let db = TempDb::new("pragmas");
        let store = Store::open(db.0.to_str().unwrap()).await.unwrap();

        // Hold several connections at once so more than one is checked.
        let mut conns = Vec::new();
        for _ in 0..3 {
            conns.push(store.pool().acquire().await.unwrap());
        }
        for conn in &mut conns {
            let fk: i64 = sqlx::query_scalar("PRAGMA foreign_keys")
                .fetch_one(&mut **conn)
                .await
                .unwrap();
            let journal: String = sqlx::query_scalar("PRAGMA journal_mode")
                .fetch_one(&mut **conn)
                .await
                .unwrap();
            let sync: i64 = sqlx::query_scalar("PRAGMA synchronous")
                .fetch_one(&mut **conn)
                .await
                .unwrap();
            let busy: i64 = sqlx::query_scalar("PRAGMA busy_timeout")
                .fetch_one(&mut **conn)
                .await
                .unwrap();
            assert_eq!(fk, 1, "foreign_keys must be ON (TDD §2.2.2)");
            assert_eq!(journal, "wal");
            assert_eq!(sync, 1, "synchronous must be NORMAL");
            assert_eq!(busy, 5000);
        }
        drop(conns);
        store.close().await;
    }

    #[tokio::test]
    async fn foreign_key_cascades_fire() {
        let db = TempDb::new("cascade");
        let store = Store::open(db.0.to_str().unwrap()).await.unwrap();
        let pool = store.pool();

        sqlx::query(
            "INSERT INTO rooms (id, slug, short_code, name, created_at, last_active_at)
             VALUES ('r1', 's1', 'c1', 'Room', 0, 0)",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO sessions (id, room_id, started_at) VALUES ('s1', 'r1', 0)")
            .execute(pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM rooms WHERE id = 'r1'")
            .execute(pool)
            .await
            .unwrap();
        let orphans: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sessions")
            .fetch_one(pool)
            .await
            .unwrap();
        assert_eq!(orphans, 0, "ON DELETE CASCADE did not fire");

        // And an insert pointing at a missing parent is rejected.
        let dangling =
            sqlx::query("INSERT INTO sessions (id, room_id, started_at) VALUES ('s2', 'nope', 0)")
                .execute(pool)
                .await;
        assert!(dangling.is_err(), "foreign key was not enforced");
        store.close().await;
    }
}
