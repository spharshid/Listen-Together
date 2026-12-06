//! The HTTP contract: health, JSON 404s under /api, and SPA fallback.
//!
//! These run against whatever `web/dist` holds (the real build, CI's one-file
//! placeholder, or nothing at all); every assertion holds in all three cases.

use std::path::PathBuf;
use std::sync::Arc;

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use listen_together::config::Config;
use listen_together::store::Store;
use listen_together::web::{AppState, router};
use tower::ServiceExt;

struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn app(tag: &str) -> (axum::Router, TempDir) {
    let dir = TempDir(std::env::temp_dir().join(format!(
        "listen-together-http-{tag}-{}-{}",
        std::process::id(),
        listen_together::now_ms()
    )));
    let db = dir.0.join("test.db");
    let config = Config::from_lookup(|key| match key {
        "DATABASE_URL" => db.to_str().map(str::to_owned),
        "YOUTUBE_API_KEY" => Some(String::new()), // empty means unset
        _ => None,
    })
    .unwrap();
    let store = Store::open(&config.database_url).await.unwrap();
    let state = AppState {
        config: Arc::new(config),
        store,
    };
    (router(state), dir)
}

async fn get(app: &axum::Router, path: &str) -> (StatusCode, String, String) {
    let response = app
        .clone()
        .oneshot(Request::get(path).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .map(|v| v.to_str().unwrap().to_owned())
        .unwrap_or_default();
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        content_type,
        String::from_utf8_lossy(&body).into_owned(),
    )
}

#[tokio::test]
async fn health_reports_ok_and_disabled_sources() {
    let (app, _dir) = app("health").await;
    let (status, content_type, body) = get(&app, "/api/health").await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        content_type.starts_with("application/json"),
        "{content_type}"
    );
    let json: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(json["status"], "ok");
    assert_eq!(json["database"], "ok");
    assert_eq!(json["version"], listen_together::VERSION);
    assert_eq!(json["sources"]["library"], false);
    assert_eq!(json["sources"]["youtube"], false);
}

#[tokio::test]
async fn unknown_api_paths_are_json_404s_never_the_spa() {
    let (app, _dir) = app("api404").await;
    for path in ["/api", "/api/", "/api/nope", "/api/rooms/abc/def"] {
        let (status, content_type, body) = get(&app, path).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
        assert!(
            content_type.starts_with("application/json"),
            "{path}: {content_type}"
        );
        let json: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(json["error"], "notFound", "{path}");
    }
}

#[tokio::test]
async fn other_paths_fall_back_to_the_client() {
    let (app, _dir) = app("spa").await;
    let (root_status, root_type, root_body) = get(&app, "/").await;
    assert_eq!(root_status, StatusCode::OK);
    assert!(root_type.starts_with("text/html"), "{root_type}");

    for path in ["/some/route", "/room/abc123", "/index.html"] {
        let (status, content_type, body) = get(&app, path).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        assert!(
            content_type.starts_with("text/html"),
            "{path}: {content_type}"
        );
        assert_eq!(body, root_body, "{path} should serve index.html");
    }
}

#[tokio::test]
async fn non_get_requests_outside_the_api_are_rejected() {
    let (app, _dir) = app("method").await;
    let response = app
        .oneshot(Request::post("/some/route").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
}
