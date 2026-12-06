//! Runtime configuration, read once from the environment at startup.
//!
//! Everything optional degrades and never blocks startup (NFR-15.11 AC4, plan
//! §2 rule 5). An empty value is treated exactly like an unset one, because
//! docker-compose passes `KEY=` for every key the operator leaves blank.

use std::fmt;
use std::path::PathBuf;

pub const DEFAULT_PORT: u16 = 3000;
pub const DEFAULT_DATABASE_URL: &str = "data/listen-together.db";

#[derive(Clone, PartialEq, Eq)]
pub struct Config {
    /// `PORT` — the server listens on `0.0.0.0:{port}`.
    pub port: u16,
    /// `DATABASE_URL` — a file path, or a `sqlite:` URL. Created if missing.
    pub database_url: String,
    /// `LIBRARY_PATH` — the operator's music folder. `None` disables the
    /// Library source: unset, empty, or not a readable directory.
    pub library_path: Option<PathBuf>,
    /// `YOUTUBE_API_KEY` — `None` disables YouTube search and lookup.
    pub youtube_api_key: Option<String>,
    /// `LASTFM_API_KEY` — `None` disables Last.fm-backed suggestions.
    pub lastfm_api_key: Option<String>,
}

/// A value that is set but unusable, and that cannot be safely defaulted.
#[derive(Debug, PartialEq, Eq)]
pub struct ConfigError(String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

/// API keys are secrets: never let them reach a log line.
impl fmt::Debug for Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let redact = |v: &Option<String>| v.as_ref().map(|_| "<set>");
        f.debug_struct("Config")
            .field("port", &self.port)
            .field("database_url", &self.database_url)
            .field("library_path", &self.library_path)
            .field("youtube_api_key", &redact(&self.youtube_api_key))
            .field("lastfm_api_key", &redact(&self.lastfm_api_key))
            .finish()
    }
}

impl Config {
    /// Reads the process environment.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    /// Reads configuration through `lookup`, so tests need not touch the
    /// process environment. Values are trimmed; empty means unset.
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        let get = |key: &str| {
            lookup(key)
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
        };

        let port = match get("PORT") {
            None => DEFAULT_PORT,
            Some(raw) => raw.parse().map_err(|_| {
                ConfigError(format!(
                    "PORT must be a number from 0 to 65535, got {raw:?}"
                ))
            })?,
        };

        let library_path = get("LIBRARY_PATH").and_then(|raw| {
            let path = PathBuf::from(raw);
            if path.is_dir() {
                Some(path)
            } else {
                tracing::warn!(
                    path = %path.display(),
                    "LIBRARY_PATH is not a readable directory; the Library source is disabled"
                );
                None
            }
        });

        Ok(Self {
            port,
            database_url: get("DATABASE_URL").unwrap_or_else(|| DEFAULT_DATABASE_URL.to_owned()),
            library_path,
            youtube_api_key: get("YOUTUBE_API_KEY"),
            lastfm_api_key: get("LASTFM_API_KEY"),
        })
    }

    pub fn library_enabled(&self) -> bool {
        self.library_path.is_some()
    }

    pub fn youtube_enabled(&self) -> bool {
        self.youtube_api_key.is_some()
    }

    pub fn lastfm_enabled(&self) -> bool {
        self.lastfm_api_key.is_some()
    }

    /// Logs which optional features are on and which are disabled, and why.
    pub fn log_features(&self) {
        match &self.library_path {
            Some(path) => tracing::info!(path = %path.display(), "Library source enabled"),
            None => tracing::warn!("Library source disabled: LIBRARY_PATH is not set"),
        }
        if self.youtube_enabled() {
            tracing::info!("YouTube source enabled");
        } else {
            tracing::warn!("YouTube source disabled: YOUTUBE_API_KEY is not set");
        }
        if self.lastfm_enabled() {
            tracing::info!("Last.fm suggestions enabled");
        } else {
            tracing::warn!("Last.fm suggestions disabled: LASTFM_API_KEY is not set");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn config(vars: &[(&str, &str)]) -> Result<Config, ConfigError> {
        let map: HashMap<String, String> = vars
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        Config::from_lookup(|key| map.get(key).cloned())
    }

    #[test]
    fn nothing_set_gives_defaults_and_disables_optional_features() {
        let c = config(&[]).unwrap();
        assert_eq!(c.port, DEFAULT_PORT);
        assert_eq!(c.database_url, DEFAULT_DATABASE_URL);
        assert!(!c.library_enabled() && !c.youtube_enabled() && !c.lastfm_enabled());
    }

    #[test]
    fn empty_values_are_treated_as_unset() {
        let c = config(&[
            ("PORT", ""),
            ("DATABASE_URL", " "),
            ("LIBRARY_PATH", ""),
            ("YOUTUBE_API_KEY", ""),
            ("LASTFM_API_KEY", "  "),
        ])
        .unwrap();
        assert_eq!(c, config(&[]).unwrap());
    }

    #[test]
    fn values_are_read() {
        let dir = std::env::temp_dir();
        let c = config(&[
            ("PORT", "8080"),
            ("DATABASE_URL", "/data/x.db"),
            ("LIBRARY_PATH", dir.to_str().unwrap()),
            ("YOUTUBE_API_KEY", "yt"),
            ("LASTFM_API_KEY", "fm"),
        ])
        .unwrap();
        assert_eq!(c.port, 8080);
        assert_eq!(c.database_url, "/data/x.db");
        assert_eq!(c.library_path.as_deref(), Some(dir.as_path()));
        assert_eq!(c.youtube_api_key.as_deref(), Some("yt"));
        assert_eq!(c.lastfm_api_key.as_deref(), Some("fm"));
    }

    #[test]
    fn missing_library_folder_disables_library_instead_of_failing() {
        let c = config(&[("LIBRARY_PATH", "/definitely/not/a/real/folder")]).unwrap();
        assert!(!c.library_enabled());
    }

    #[test]
    fn invalid_port_is_an_error() {
        assert!(config(&[("PORT", "eighty")]).is_err());
        assert!(config(&[("PORT", "70000")]).is_err());
    }

    #[test]
    fn debug_output_redacts_keys() {
        let c = config(&[("YOUTUBE_API_KEY", "secret-yt")]).unwrap();
        assert!(!format!("{c:?}").contains("secret-yt"));
    }
}
