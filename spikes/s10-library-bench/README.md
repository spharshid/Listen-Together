# S10 — Library scan throughput and transcode cost

**Question.** How fast can the server index a music folder, and how much CPU does a server-side Opus transcode cost for each listener? Above all, what are these figures on a Raspberry Pi 4/5, the self-hosting floor?

**Numbers it produces.**
1. **Scan throughput** in files/s, with failures by category, over a library of about 10,000 files. The same run gives the share of files the scanner can't read (unsupported codec, broken header) and the share with no duration or no tags in their headers.
2. **Transcode real-time factor (RTF) per stream**, as CPU-seconds per audio-second, split into decode, resample and encode. It is measured for 1, 2 and 4 concurrent streams, so you can see contention and thermal effects. `1 / RTF` streams per core gives the realtime listener ceiling.

**Where the numbers go.**
- **NFR-15.5**: the participant ceilings for library rooms, where each transcoded listener costs one stream.
- The **README self-hosting claim**, e.g. "a Pi 4 serves N transcoded listeners and indexes 10k tracks in M seconds".
- TDD §4.3 *Library indexing*, which says scan throughput "is sized by spike S10".

**Devices needed.**
- A **Raspberry Pi 4 or 5**, the claim's floor. Use the official PSU and note any case or cooling.
- Optionally a desktop, as a contrast row.
- A test library of **about 10k audio files** in mixed formats: MP3, FLAC, M4A/AAC, OGG, and any Opus/WMA/APE you have. Those last three are expected to fail and should be counted.

## Status: builds and runs

Built and smoke-tested on Windows (Rust 1.100.1, MSVC Build Tools with their bundled CMake) on 6 Dec 2026, with no code changes. On a 20 s generated WAV, `probe` read it in 6 ms, and `transcode --streams 2` ran at RTF 0.023 per stream (≈88 realtime listeners on that desktop). That only proves the tool works — **the number that matters is from a Raspberry Pi with a real library.** On Windows, CMake is not on PATH by default; it lives under `…\BuildTools\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin`.

## Build

This crate is **standalone**. The empty `[workspace]` table in `Cargo.toml` keeps it out of the root Cargo workspace, its lockfile and its `cargo deny` run.

Requirements:
- Rust stable from rustup.
- **CMake and a C compiler**, because `opus` builds the bundled libopus.
  - Pi or Debian: `sudo apt install build-essential cmake`
  - Windows: Visual Studio Build Tools and CMake

```
cd spikes/s10-library-bench
cargo build --release          # always --release: debug symphonia is 10-50x slower
```

The binary is `target/release/s10-library-bench`, or `.exe` on Windows.

## Run

### (a) Scan throughput

```
# cold cache first (Linux): what a fresh start after boot costs
sync; echo 3 | sudo tee /proc/sys/vm/drop_caches
./target/release/s10-library-bench probe /path/to/music
# then warm (run again immediately): what a rescan costs
./target/release/s10-library-bench probe /path/to/music
# a subset: --limit 2000
```

For each file it does what a library index needs:
1. probe the container;
2. read container and ID3/Vorbis/MP4 tags;
3. find the audio track and read its duration from the header;
4. confirm symphonia has a decoder for the codec.

It reports:
- files/s and MB/s, with an extrapolated 10k-file time;
- counts of ok, unsupported codec and failed files;
- files with no header duration (an indexer would have to estimate those) and files with no tags;
- a per-extension table;
- the five slowest files, and sample failure messages.

Run it on the storage the Pi would really use (SD card, USB SSD or NAS mount). Storage often matters more than the CPU.

### (b) Transcode cost

```
./target/release/s10-library-bench transcode song.flac --streams 1
./target/release/s10-library-bench transcode song.flac --streams 2
./target/release/s10-library-bench transcode song.flac --streams 4
# options: --bitrate 128000 (default)  --seconds 120 (cap per stream)
```

Each stream independently does: decode (symphonia) → stereo → resample to 48 kHz → Opus encode in 20 ms frames (libopus, `Application::Audio`). It runs flat out rather than paced, so wall time ≈ CPU time while streams ≤ cores. Run it on a **44.1 kHz FLAC**, the worst common case (lossless decode plus a resample), and on a 320 kbps MP3. On the Pi, check `vcgencmd measure_temp` and `vcgencmd get_throttled` after the 4-stream run, because a throttled Pi gives a different, real, number.

Per stream it reports the audio processed, wall time, **RTF**, the per-stage RTFs, and the effective kbps. In aggregate it reports the mean per-stream RTF and an estimate of realtime listeners: `min(streams, cpus) / RTF`.

**About the resampler.** For dependency-lightness it uses a linear-interpolation resampler, which is cheap and low quality. Production will need a proper resampler, for example rubato (MIT): FFT- or sinc-based, and several times the linear cost. The resample stage is timed separately so its cost can be scaled. If the resample RTF is a meaningful share of the total, re-measure with rubato before writing the ceiling.

## Encoder choice

| Option | Licence | Verdict |
| --- | --- | --- |
| **`opus` 0.4 → `opusic-sys` → bundled libopus 1.6** | crate MIT OR Apache-2.0; libopus BSD-3-Clause | **Chosen.** libopus is the reference encoder: the one browsers, ffmpeg and every streaming server use. The cost it measures is the cost production will pay. All licences are permissive and OSI-approved, compatible with either project licence (A1) and with NFR-15.12. Cost: the build needs CMake and a C compiler. The result still links statically into the one binary, including musl (A10). |
| Pure-Rust encoders (`opus-rs`, its fork `rusty-opus`, `ruopus`, `opus1`) | various permissive | **Not chosen for the spike.** All are 0.x and young, and their speed and conformance claims are the authors' own. They would remove CMake and C from the build, which matters for the `aarch64`/musl cross-builds in A10. They are worth a follow-up spike if the C toolchain proves painful, swapping only the encoder call in `transcode()`. |
| `audiopus` / `opus` 0.3 (`audiopus_sys`) | MIT/ISC; libopus BSD-3 | Superseded by `opus` 0.4 for the same libopus. |

symphonia (MPL-2.0) is the decoder the TDD already names. MPL-2.0 is file-level copyleft, OSI-approved and compatible with MIT and AGPL. It is pinned to **0.5**, whose API was used here. symphonia **0.6** has since been released with a reworked API, so if Phase 1 adopts 0.6, re-run (a) and (b).

## Results template

**Scan**

| Machine | Storage | Cache | Files | Elapsed s | Files/s | MB/s | Unsupported | Failed | No duration | No tags | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Pi 4 (4 GB) | | cold | | | | | | | | | |
| Pi 4 (4 GB) | | warm | | | | | | | | | |

**Transcode** (bitrate 128 kbps)

| Machine | Input (codec, Hz) | Streams | Mean RTF | Decode / resample / encode RTF | Realtime listeners (est.) | Temp / throttled | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Pi 4 | FLAC 44.1 kHz | 1 | | | | | |
| Pi 4 | FLAC 44.1 kHz | 4 | | | | | |
| Pi 4 | MP3 320k 44.1 kHz | 4 | | | | | |
