//! Spike S10: library scan throughput and Opus transcode cost.
//! Throwaway (plan section 2, rule 4). See README.md.
//!
//!   s10-library-bench probe <dir> [--limit N]
//!   s10-library-bench transcode <file> [--streams N] [--bitrate BPS] [--seconds S]

use std::collections::BTreeMap;
use std::error::Error;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::{Hint, ProbeResult};
use walkdir::WalkDir;

type Res<T> = Result<T, Box<dyn Error + Send + Sync>>;

const USAGE: &str = "usage:
  s10-library-bench probe <dir> [--limit N]
  s10-library-bench transcode <file> [--streams N] [--bitrate BPS] [--seconds S]";

/// Extensions a music folder plausibly holds. Some (opus, wv, ape, wma) are not decodable
/// by symphonia 0.5; they are included on purpose so the failure count is realistic.
const AUDIO_EXTS: &[&str] = &[
    "mp3", "flac", "ogg", "oga", "opus", "m4a", "mp4", "aac", "alac", "wav", "aif", "aiff", "aifc",
    "caf", "mka", "webm", "wv", "ape", "wma",
];

const OPUS_RATE: u32 = 48_000;
const FRAME: usize = 960; // 20 ms at 48 kHz, per channel

fn main() {
    if let Err(e) = run() {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}

fn flag<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .map(String::as_str)
}

fn run() -> Res<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("probe") => {
            let dir = args.get(1).ok_or(USAGE)?;
            let limit = flag(&args, "--limit").map(str::parse::<usize>).transpose()?;
            cmd_probe(Path::new(dir), limit)
        }
        Some("transcode") => {
            let file = args.get(1).ok_or(USAGE)?;
            let streams = flag(&args, "--streams").map(str::parse::<usize>).transpose()?.unwrap_or(1).max(1);
            let bitrate = flag(&args, "--bitrate").map(str::parse::<i32>).transpose()?.unwrap_or(128_000);
            let seconds = flag(&args, "--seconds").map(str::parse::<f64>).transpose()?;
            cmd_transcode(Path::new(file), streams, bitrate, seconds)
        }
        _ => Err(USAGE.into()),
    }
}

fn open_format(path: &Path) -> Res<ProbeResult> {
    let file = File::open(path)?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    let probed = symphonia::default::get_probe().format(
        &hint,
        mss,
        &FormatOptions::default(),
        &MetadataOptions::default(),
    )?;
    Ok(probed)
}

// ------------------------------------------------------------------ probe

enum Outcome {
    Ok { tags: usize, duration_s: Option<f64> },
    UnsupportedCodec(String),
    Failed(String),
}

/// What a library scan does per file: open, probe the container, read tags,
/// find the audio track, and confirm a decoder exists for it.
fn probe_one(path: &Path) -> Outcome {
    let mut probed = match open_format(path) {
        Ok(p) => p,
        Err(e) => return Outcome::Failed(format!("probe: {e}")),
    };
    let mut tags = probed
        .metadata
        .get()
        .as_ref()
        .and_then(|m| m.current())
        .map(|r| r.tags().len())
        .unwrap_or(0);
    let mut format = probed.format;
    tags += format.metadata().current().map(|r| r.tags().len()).unwrap_or(0);
    let track = match format.tracks().iter().find(|t| t.codec_params.codec != CODEC_TYPE_NULL) {
        Some(t) => t,
        None => return Outcome::Failed("no audio track".into()),
    };
    let p = &track.codec_params;
    let duration_s = match (p.n_frames, p.sample_rate) {
        (Some(n), Some(sr)) if sr > 0 => Some(n as f64 / sr as f64),
        _ => None,
    };
    match symphonia::default::get_codecs().make(p, &DecoderOptions::default()) {
        Ok(_) => Outcome::Ok { tags, duration_s },
        Err(e) => Outcome::UnsupportedCodec(e.to_string()),
    }
}

fn cmd_probe(root: &Path, limit: Option<usize>) -> Res<()> {
    let t0 = Instant::now();
    let (mut files, mut ok, mut unsupported, mut failed) = (0usize, 0usize, 0usize, 0usize);
    let (mut walk_errors, mut non_audio, mut no_duration, mut tagless) = (0usize, 0usize, 0usize, 0usize);
    let mut bytes = 0u64;
    let mut audio_s = 0.0f64;
    let mut per_ext: BTreeMap<String, [usize; 3]> = BTreeMap::new(); // seen, ok, unsupported
    let mut samples: Vec<(PathBuf, String)> = Vec::new();
    let mut slowest: Vec<(Duration, PathBuf)> = Vec::new();

    for entry in WalkDir::new(root).follow_links(true) {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => {
                walk_errors += 1;
                continue;
            }
        };
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if !AUDIO_EXTS.contains(&ext.as_str()) {
            non_audio += 1;
            continue;
        }
        if limit.map_or(false, |l| files >= l) {
            break;
        }
        files += 1;
        bytes += entry.metadata().map(|m| m.len()).unwrap_or(0);
        let counters = per_ext.entry(ext).or_insert([0; 3]);
        counters[0] += 1;

        let t = Instant::now();
        let outcome = probe_one(path);
        let dt = t.elapsed();
        slowest.push((dt, path.to_path_buf()));
        slowest.sort_by(|a, b| b.0.cmp(&a.0));
        slowest.truncate(5);

        match outcome {
            Outcome::Ok { tags, duration_s } => {
                ok += 1;
                counters[1] += 1;
                if tags == 0 {
                    tagless += 1;
                }
                match duration_s {
                    Some(d) => audio_s += d,
                    None => no_duration += 1,
                }
            }
            Outcome::UnsupportedCodec(msg) => {
                unsupported += 1;
                counters[2] += 1;
                if samples.len() < 20 {
                    samples.push((path.to_path_buf(), format!("unsupported codec: {msg}")));
                }
            }
            Outcome::Failed(msg) => {
                failed += 1;
                if samples.len() < 20 {
                    samples.push((path.to_path_buf(), msg));
                }
            }
        }
        if files % 500 == 0 {
            eprintln!("  ... {files} files, {:.0} files/s", files as f64 / t0.elapsed().as_secs_f64());
        }
    }

    let secs = t0.elapsed().as_secs_f64();
    let rate = if secs > 0.0 { files as f64 / secs } else { 0.0 };
    println!("S10 probe: {}", root.display());
    println!("  audio files     : {files}  ({:.1} MB, {:.1} h of audio where duration known)", bytes as f64 / 1e6, audio_s / 3600.0);
    println!("  elapsed         : {secs:.2} s");
    println!("  THROUGHPUT      : {rate:.1} files/s  ({:.1} MB/s of file size)", bytes as f64 / 1e6 / secs.max(1e-9));
    if rate > 0.0 {
        println!("  10k-file scan   : ~{:.0} s at this rate", 10_000.0 / rate);
    }
    println!("  ok              : {ok}");
    println!("  unsupported codec: {unsupported}");
    println!("  failed          : {failed}");
    println!("  no duration in header: {no_duration}   no tags: {tagless}");
    println!("  non-audio files skipped: {non_audio}   walk errors: {walk_errors}");
    println!("  by extension (seen / ok / unsupported codec):");
    for (ext, c) in &per_ext {
        println!("    {ext:6} {:6} {:6} {:6}", c[0], c[1], c[2]);
    }
    println!("  slowest files:");
    for (d, p) in &slowest {
        println!("    {:8.1} ms  {}", d.as_secs_f64() * 1000.0, p.display());
    }
    if !samples.is_empty() {
        println!("  sample failures:");
        for (p, m) in &samples {
            println!("    {}  — {m}", p.display());
        }
    }
    Ok(())
}

// ------------------------------------------------------------------ transcode

/// Streaming linear-interpolation resampler, interleaved stereo. Cheap and low quality on
/// purpose: it keeps this spike dependency-light. A production sinc/FFT resampler costs
/// more; the resample stage is timed separately so that cost can be substituted.
struct Linear {
    step: f64,
    pos: f64,
    buf: Vec<f32>,
}

impl Linear {
    fn new(from: u32, to: u32) -> Self {
        Linear { step: from as f64 / to as f64, pos: 0.0, buf: Vec::new() }
    }

    fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        self.buf.extend_from_slice(input);
        let frames = self.buf.len() / 2;
        while self.pos + 1.0 < frames as f64 {
            let i = self.pos as usize;
            let f = (self.pos - i as f64) as f32;
            let a = &self.buf[i * 2..i * 2 + 4];
            out.push(a[0] + (a[2] - a[0]) * f);
            out.push(a[1] + (a[3] - a[1]) * f);
            self.pos += self.step;
        }
        let consumed = (self.pos as usize).min(frames);
        self.buf.drain(..consumed * 2);
        self.pos -= consumed as f64;
    }
}

#[derive(Default)]
struct Stats {
    audio_s: f64,
    wall: Duration,
    decode: Duration,
    resample: Duration,
    encode: Duration,
    packets: u64,
    opus_bytes: u64,
    in_rate: u32,
    in_channels: usize,
}

/// Decode → stereo → 48 kHz → Opus 20 ms frames, flat out (not paced), one stream.
fn transcode(path: &Path, bitrate: i32, cap_s: Option<f64>) -> Res<Stats> {
    let wall0 = Instant::now();
    let mut format = open_format(path)?.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or("no audio track")?;
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs().make(&track.codec_params, &DecoderOptions::default())?;

    let mut encoder = opus::Encoder::new(OPUS_RATE, opus::Channels::Stereo, opus::Application::Audio)?;
    encoder.set_bitrate(opus::Bitrate::Bits(bitrate))?;

    let mut st = Stats::default();
    let mut sample_buf: Option<SampleBuffer<f32>> = None;
    let (mut sb_frames, mut sb_channels) = (0u64, 0usize);
    let mut resampler: Option<Linear> = None;
    let mut stereo: Vec<f32> = Vec::new();
    let mut resampled: Vec<f32> = Vec::new();
    let mut pending: Vec<f32> = Vec::new();
    let mut packet_out = vec![0u8; 4000];
    let cap_frames = cap_s.map(|s| (s * OPUS_RATE as f64) as u64);
    let mut frames_out = 0u64;

    loop {
        // --- decode
        let t = Instant::now();
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(SymError::ResetRequired) => break,
            Err(e) => return Err(e.into()),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            // A corrupt or truncated packet: skip it, as a player would.
            Err(SymError::DecodeError(_)) | Err(SymError::IoError(_)) => continue,
            Err(e) => return Err(e.into()),
        };
        let spec = *decoded.spec();
        let channels = spec.channels.count();
        let need = decoded.capacity() as u64;
        if decoded.frames() == 0 || channels == 0 {
            continue;
        }
        if sample_buf.is_none() || sb_frames < need || sb_channels != channels {
            sample_buf = Some(SampleBuffer::<f32>::new(need, spec));
            sb_frames = need;
            sb_channels = channels;
        }
        let sb = sample_buf.as_mut().expect("allocated above");
        sb.copy_interleaved_ref(decoded);
        stereo.clear();
        if channels == 1 {
            for &s in sb.samples() {
                stereo.push(s);
                stereo.push(s);
            }
        } else {
            for f in sb.samples().chunks_exact(channels) {
                stereo.push(f[0]);
                stereo.push(f[1]);
            }
        }
        st.in_rate = spec.rate;
        st.in_channels = channels;
        st.decode += t.elapsed();

        // --- resample
        let t = Instant::now();
        let at48: &[f32] = if spec.rate == OPUS_RATE {
            &stereo
        } else {
            let r = resampler.get_or_insert_with(|| Linear::new(spec.rate, OPUS_RATE));
            resampled.clear();
            r.process(&stereo, &mut resampled);
            &resampled
        };
        st.resample += t.elapsed();

        // --- encode
        let t = Instant::now();
        pending.extend_from_slice(at48);
        let mut off = 0;
        while pending.len() - off >= FRAME * 2 {
            let n = encoder.encode_float(&pending[off..off + FRAME * 2], &mut packet_out)?;
            st.opus_bytes += n as u64;
            st.packets += 1;
            off += FRAME * 2;
            frames_out += FRAME as u64;
        }
        pending.drain(..off);
        st.encode += t.elapsed();

        if cap_frames.map_or(false, |c| frames_out >= c) {
            break;
        }
    }
    st.audio_s = frames_out as f64 / OPUS_RATE as f64;
    st.wall = wall0.elapsed();
    Ok(st)
}

fn cmd_transcode(file: &Path, streams: usize, bitrate: i32, cap: Option<f64>) -> Res<()> {
    let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
    println!("S10 transcode: {}  streams={streams}  bitrate={bitrate} bps  cpus={cpus}", file.display());
    let t0 = Instant::now();
    let results: Vec<Res<Stats>> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..streams)
            .map(|_| s.spawn(move || transcode(file, bitrate, cap)))
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().unwrap_or_else(|_| Err("thread panicked".into())))
            .collect()
    });
    let wall = t0.elapsed().as_secs_f64();

    let mut total_audio = 0.0;
    for (i, r) in results.iter().enumerate() {
        match r {
            Ok(st) => {
                let a = st.audio_s.max(1e-9);
                total_audio += st.audio_s;
                println!(
                    "  stream {i}: {:.1} s audio ({} Hz, {} ch) in {:.2} s  RTF {:.4}  [decode {:.4} · resample {:.4} · encode {:.4}]  {:.0} kbps, {} packets",
                    st.audio_s,
                    st.in_rate,
                    st.in_channels,
                    st.wall.as_secs_f64(),
                    st.wall.as_secs_f64() / a,
                    st.decode.as_secs_f64() / a,
                    st.resample.as_secs_f64() / a,
                    st.encode.as_secs_f64() / a,
                    st.opus_bytes as f64 * 8.0 / a / 1000.0,
                    st.packets
                );
            }
            Err(e) => println!("  stream {i}: FAILED — {e}"),
        }
    }
    let ok: Vec<&Stats> = results.iter().filter_map(|r| r.as_ref().ok()).collect();
    if ok.is_empty() {
        return Err("every stream failed".into());
    }
    let mean_rtf = ok.iter().map(|s| s.wall.as_secs_f64() / s.audio_s.max(1e-9)).sum::<f64>() / ok.len() as f64;
    println!("  wall for all streams     : {wall:.2} s");
    println!("  MEAN PER-STREAM RTF      : {mean_rtf:.4}  (CPU-seconds per audio-second while {streams} ran concurrently)");
    println!("  aggregate throughput     : {:.1} audio-s per wall-s", total_audio / wall.max(1e-9));
    if mean_rtf > 0.0 {
        println!(
            "  => realtime listeners this machine could feed ≈ {:.0}  (min(streams, cpus) / RTF, before any headroom)",
            (streams.min(cpus) as f64) / mean_rtf
        );
    }
    Ok(())
}
