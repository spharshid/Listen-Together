//! Socket gateway: the realtime transport (TDD §1.2, §6), served at `/socket.io`.
//!
//! Phase 0 is deliberately minimal: on connect, the server says hello with its
//! wall clock, which seeds clock-offset estimation (TDD §3.2). Rooms, playback
//! and the rest of §6 arrive in Phase 1.

use socketioxide::SocketIo;
use socketioxide::extract::SocketRef;
use socketioxide::layer::SocketIoLayer;

use crate::protocol::{ServerHello, events};

/// Builds the Socket.IO layer and its handle. Keep the handle to close every
/// socket on shutdown.
pub fn build() -> (SocketIoLayer, SocketIo) {
    let (layer, io) = SocketIo::new_layer();
    io.ns("/", on_connect);
    (layer, io)
}

async fn on_connect(socket: SocketRef) {
    tracing::debug!(sid = %socket.id, "socket connected");
    let hello = ServerHello {
        server_time_ms: crate::now_ms(),
        version: crate::VERSION.to_owned(),
    };
    if let Err(err) = socket.emit(events::SERVER_HELLO, &hello) {
        tracing::warn!(sid = %socket.id, %err, "could not send server:hello");
    }
}
