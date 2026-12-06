//! HTTP: the JSON API under `/api`, and the embedded client everywhere else.
//!
//! - `/api/*` is always JSON. An unknown API path is a JSON 404, never the
//!   SPA's `index.html`, so a client calling a missing endpoint sees an error
//!   rather than a page of HTML.
//! - Every other GET is an embedded file from `web/dist`, or `index.html` so
//!   the client's router can handle the path (SPA routing).
//!
//! `web/dist` is baked into release builds by rust-embed and read from disk in
//! debug builds. It may not exist at all (a fresh clone before `npm run build`),
//! which must neither break compilation nor crash the server: the client is
//! then replaced by a short page explaining how to build it.

use std::sync::Arc;

use axum::Router;
use axum::extract::State;
use axum::http::{HeaderValue, Method, StatusCode, Uri, header};
use axum::response::{Html, IntoResponse, Json, Response};
use axum::routing::{any, get};
use rust_embed::RustEmbed;

use crate::config::Config;
use crate::protocol::{ApiError, HealthResponse, HealthStatus, SourcesHealth};
use crate::store::Store;

#[derive(RustEmbed)]
#[folder = "../web/dist"]
#[allow_missing = true]
struct Assets;

/// Shared by every handler.
#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    pub store: Store,
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api", any(api_not_found))
        .route("/api/", any(api_not_found))
        .route("/api/{*rest}", any(api_not_found))
        .fallback(client)
        .with_state(state)
}

async fn health(State(state): State<AppState>) -> Response {
    let database = if state.store.is_healthy().await {
        HealthStatus::Ok
    } else {
        HealthStatus::Error
    };
    let body = HealthResponse {
        status: database,
        version: crate::VERSION.to_owned(),
        database,
        sources: SourcesHealth {
            library: state.config.library_enabled(),
            youtube: state.config.youtube_enabled(),
        },
    };
    let status = match database {
        HealthStatus::Ok => StatusCode::OK,
        HealthStatus::Error => StatusCode::SERVICE_UNAVAILABLE,
    };
    (status, no_store(), Json(body)).into_response()
}

async fn api_not_found() -> Response {
    let body = ApiError {
        error: "notFound".to_owned(),
    };
    (StatusCode::NOT_FOUND, Json(body)).into_response()
}

fn no_store() -> [(header::HeaderName, HeaderValue); 1] {
    [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))]
}

/// The embedded client: the file at `uri`, or `index.html` for any other path.
async fn client(method: Method, uri: Uri) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }

    let path = uri.path().trim_start_matches('/');
    if !path.is_empty()
        && let Some(file) = Assets::get(path)
    {
        // Vite fingerprints everything under assets/, so those never change.
        let cache = if path.starts_with("assets/") {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        return file_response(file, cache);
    }

    match Assets::get("index.html") {
        Some(index) => file_response(index, "no-cache"),
        None => not_built(),
    }
}

fn file_response(file: rust_embed::EmbeddedFile, cache: &'static str) -> Response {
    let mime = file.metadata.mimetype();
    let content_type = HeaderValue::from_str(mime)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));
    (
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, HeaderValue::from_static(cache)),
        ],
        file.data,
    )
        .into_response()
}

/// Served instead of the client when `web/dist` has not been built.
fn not_built() -> Response {
    const PAGE: &str = "<!doctype html>
<html lang=\"en\">
<meta charset=\"utf-8\">
<title>Listen Together</title>
<body style=\"font-family: system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; padding: 0 1rem\">
<h1>Listen Together</h1>
<p>The server is running, but the web client has not been built.</p>
<p>Run <code>npm run build</code> in <code>web/</code> (then rebuild the server for a release binary),
or use <code>npm run dev</code> in <code>web/</code> and open the Vite dev server.</p>
<p>The API is up: <a href=\"/api/health\">/api/health</a>.</p>
</body>
</html>
";
    ([(header::CACHE_CONTROL, "no-cache")], Html(PAGE)).into_response()
}
