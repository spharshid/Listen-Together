//! `listen-together`: the whole platform as one process (TDD §1.1).
//!
//! `./listen-together` with no configuration is a complete deployment: it
//! listens on port 3000 and keeps its state in `data/listen-together.db`.

use std::net::{Ipv4Addr, SocketAddr};
use std::process::ExitCode;
use std::sync::Arc;

use listen_together::config::Config;
use listen_together::store::Store;
use listen_together::web::{self, AppState};
use listen_together::{VERSION, gateway};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info,sqlx=warn")),
        )
        .init();

    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            tracing::error!("{err}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    tracing::info!(version = VERSION, "starting Listen Together");

    let config = Config::from_env()?;
    config.log_features();

    let store = Store::open(&config.database_url).await?;
    tracing::info!(database = %config.database_url, "database ready");

    let (socket_layer, io) = gateway::build();
    let app = web::router(AppState {
        config: Arc::new(config.clone()),
        store: store.clone(),
    })
    .layer(socket_layer);

    let addr = SocketAddr::from((Ipv4Addr::UNSPECIFIED, config.port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("cannot listen on {addr}: {e}"))?;
    tracing::info!("listening on http://{addr}");

    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            shutdown_signal().await;
            tracing::info!("shutting down");
            // Upgraded WebSockets are not tracked by graceful shutdown; close
            // every socket so clients see a clean disconnect.
            io.close().await;
        })
        .await?;

    store.close().await;
    tracing::info!("stopped");
    Ok(())
}

/// Ctrl+C everywhere, and SIGTERM on Unix (`docker stop`).
async fn shutdown_signal() {
    let ctrl_c = async {
        if let Err(err) = tokio::signal::ctrl_c().await {
            tracing::error!(%err, "cannot listen for Ctrl+C");
            std::future::pending::<()>().await;
        }
    };

    #[cfg(unix)]
    let terminate = async {
        use tokio::signal::unix::{SignalKind, signal};
        match signal(SignalKind::terminate()) {
            Ok(mut sigterm) => {
                sigterm.recv().await;
            }
            Err(err) => {
                tracing::error!(%err, "cannot listen for SIGTERM");
                std::future::pending::<()>().await;
            }
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {}
        () = terminate => {}
    }
}
