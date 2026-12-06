# Phase 0 spikes

Plan §3.2, Track B. **Spikes produce numbers, not keepers** (plan §2, rule 4). This code is thrown away once its number is recorded in the document named below. The exception is the S1/S2 method, which becomes Phase 1's sync gate.

| Spike | Folder | Question | Run with | Number goes into |
| --- | --- | --- | --- | --- |
| S1/S2 | [s1-s2-youtube-sync/](s1-s2-youtube-sync/) | What divergence can two devices hold on YouTube? | `python server.py` + two devices on the LAN, 30 min; `python analyse.py results/` | TDD §3.5 `syncToleranceMs` |
| S3 | [s3-dual-iframe-memory/](s3-dual-iframe-memory/) | Do two IFrame players exhaust mobile memory? | `python -m http.server`; low-end Android + iPhone | FR-8.10 on YouTube: build or decline (TDD §4.4) |
| S6 | [s6-ios-background/](s6-ios-background/) | Exact iOS behaviour on lock, tab/app switch, call, Control Centre | `python -m http.server`; iPhone with Safari and Chrome | NFR-15.8 disclosure copy |
| S9 | [s9-convolver-latency/](s9-convolver-latency/) | Does convolution add delay mistakable for loss of sync? | open `index.html`; desktop browsers + iPhone | FR-8.5 AC2 threshold |
| S10 | [s10-library-bench/](s10-library-bench/) | Library scan throughput and transcode cost | `cargo run --release -- probe …` / `transcode …` on a Pi 4/5 | NFR-15.5 library-room ceilings; README self-hosting claim |

Rules for all of them:
- No dependencies beyond the Python standard library or a static page. S10 is the exception: a standalone Rust crate kept outside the root workspace.
- No external services except the YouTube IFrame API, which S1/S2, S3 and S6 exist to measure.
- Every page that embeds YouTube ships a placeholder video ID. Replace it with an **embeddable** video before running.

**Gate (plan §3.2):** each spike's number is recorded in the document named.
