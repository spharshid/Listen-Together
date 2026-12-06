#!/usr/bin/env python3
"""S1/S2 time + room server. Throwaway: Phase 1 re-implements this on Axum.

Standard library only. Serves ./static and four endpoints:

  GET  /api/time?t0=<client ms>   -> {"t0", "tServer"}       Cristian offset estimation (TDD 3.2)
  GET  /api/room                  -> room virtual clock       (TDD 3.1)
  POST /api/room  {"action": ...} -> apply a transition, return the new clock
  POST /api/upload?session=..&device=..  (text/csv body)  -> saved under ./results/

Room actions (JSON body):
  {"action": "load",  "videoId": "...", "positionMs": 0}
  {"action": "play"}
  {"action": "pause"}
  {"action": "seek",  "positionMs": 123456}

Run:  python server.py [--port 8765] [--host 0.0.0.0] [--video VIDEO_ID]
"""

import argparse
import json
import os
import re
import socket
import sys
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(HERE, "static")
RESULTS = os.path.join(HERE, "results")
MAX_UPLOAD = 64 * 1024 * 1024
SAFE = re.compile(r"[^A-Za-z0-9_-]+")


def now_ms() -> float:
    """Server wall clock in ms, sub-millisecond resolution."""
    return time.time() * 1000.0


class Room:
    """One virtual clock. Position is derived, never stored while playing (TDD 3.1)."""

    def __init__(self, video_id: str):
        self.lock = threading.Lock()
        self.video_id = video_id
        self.status = "paused"
        self.started_at = now_ms()
        self.offset_ms = 0.0
        self.paused_position_ms = 0.0
        self.version = 0

    def position_at(self, t: float) -> float:
        if self.status == "playing":
            return self.offset_ms + (t - self.started_at)
        return self.paused_position_ms

    def snapshot(self) -> dict:
        return {
            "videoId": self.video_id,
            "status": self.status,
            "startedAtEpochMs": self.started_at,
            "offsetMs": self.offset_ms,
            "pausedPositionMs": self.paused_position_ms,
            "version": self.version,
            "serverNowMs": now_ms(),
        }

    def apply(self, body: dict) -> dict:
        action = body.get("action")
        with self.lock:
            t = now_ms()
            if action == "load":
                vid = str(body.get("videoId") or "").strip()
                if not re.fullmatch(r"[A-Za-z0-9_-]{6,20}", vid):
                    raise ValueError("videoId must be a YouTube video id")
                self.video_id = vid
                self.status = "playing"
                self.started_at = t
                self.offset_ms = float(body.get("positionMs") or 0)
                self.paused_position_ms = 0.0
            elif action == "play":
                if self.status != "playing":
                    self.status = "playing"
                    self.started_at = t
                    self.offset_ms = self.paused_position_ms
            elif action == "pause":
                if self.status == "playing":
                    self.paused_position_ms = self.position_at(t)
                    self.status = "paused"
            elif action == "seek":
                pos = max(0.0, float(body.get("positionMs") or 0))
                if self.status == "playing":
                    self.started_at = t
                    self.offset_ms = pos
                else:
                    self.paused_position_ms = pos
            else:
                raise ValueError("unknown action %r" % (action,))
            self.version += 1
            return self.snapshot()


ROOM = Room("REPLACE_WITH_VIDEO_ID")


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"  # keep-alive: time samples must not pay a TCP handshake

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=STATIC, **kwargs)

    def log_message(self, fmt, *args):
        # Time polls are frequent; only log non-API traffic and errors.
        if "/api/time" in self.path or "/api/room" in self.path:
            return
        sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args))

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _json(self, code: int, obj: dict):
        data = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self) -> bytes:
        n = int(self.headers.get("Content-Length") or 0)
        if n < 0 or n > MAX_UPLOAD:
            raise ValueError("body too large")
        return self.rfile.read(n) if n else b""

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/api/time":
            t_server = now_ms()  # stamp first, before any other work
            q = parse_qs(url.query)
            try:
                t0 = float(q.get("t0", ["0"])[0])
            except ValueError:
                t0 = 0.0
            return self._json(200, {"t0": t0, "tServer": t_server})
        if url.path == "/api/room":
            with ROOM.lock:
                snap = ROOM.snapshot()
            return self._json(200, snap)
        return super().do_GET()

    def do_POST(self):
        url = urlparse(self.path)
        try:
            body = self._body()
        except ValueError as e:
            return self._json(413, {"error": str(e)})
        if url.path == "/api/room":
            try:
                return self._json(200, ROOM.apply(json.loads(body or b"{}")))
            except (ValueError, TypeError) as e:
                return self._json(400, {"error": str(e)})
        if url.path == "/api/upload":
            q = parse_qs(url.query)
            session = SAFE.sub("", q.get("session", ["nosession"])[0])[:40] or "nosession"
            device = SAFE.sub("_", q.get("device", ["device"])[0])[:40] or "device"
            os.makedirs(RESULTS, exist_ok=True)
            name = "%s-%s.csv" % (device, session)
            path = os.path.join(RESULTS, name)
            with open(path, "wb") as f:
                f.write(body)
            return self._json(200, {"saved": "results/" + name, "bytes": len(body)})
        return self._json(404, {"error": "not found"})


def lan_addresses():
    addrs = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))  # no packet is sent; picks the outbound interface
        addrs.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            addrs.add(info[4][0])
    except OSError:
        pass
    return sorted(a for a in addrs if not a.startswith("127."))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--video", default=None, help="initial room video id (room starts paused)")
    args = ap.parse_args()
    if args.video:
        ROOM.video_id = args.video
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    httpd.daemon_threads = True
    sys.stdout.reconfigure(line_buffering=True)
    print("S1/S2 sync server on port %d" % args.port)
    print("  this machine: http://localhost:%d/" % args.port)
    for a in lan_addresses():
        print("  LAN:          http://%s:%d/" % (a, args.port))
    print("Uploads go to %s" % RESULTS)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
