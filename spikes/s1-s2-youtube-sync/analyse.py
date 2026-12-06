#!/usr/bin/env python3
"""S1/S2 analysis: per-device error and cross-device divergence from harness CSVs.

Standard library only.

    python analyse.py results/                      # every CSV in the folder
    python analyse.py a.csv b.csv [--out aligned.csv] [--max-gap-ms 600]

Per device it reports |derived - player| percentiles. For every pair of devices it
aligns the two series on the shared server timebase (each sample's serverNowMs) and
reports the cross-device divergence

    divergence(t) = playerA(t) - playerB(t) = errorB(t) - errorA(t)

where errorB is linearly interpolated at A's sample times. Positive = A ahead of B.

"steady" = both samples outside the settle window after a seek / room change;
"all"    = every sample where both players were playing the room's video.

The divergence includes each device's clock-offset estimation error, which no
in-browser measurement can observe. See README "What the number does not include".
"""

import argparse
import bisect
import csv
import glob
import os
import sys
from collections import OrderedDict

DISTURB_PREFIXES = ("seek-hard", "seek-escalated", "room", "join")


def percentile(sorted_vals, p):
    if not sorted_vals:
        return float("nan")
    i = (len(sorted_vals) - 1) * p
    lo, hi = int(i), min(int(i) + 1, len(sorted_vals) - 1)
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (i - lo)


def fnum(s):
    try:
        return float(s)
    except (TypeError, ValueError):
        return None


def load(paths):
    """Return OrderedDict key -> list of sample dicts, plus per-key event lists."""
    devices = OrderedDict()
    events = {}
    for path in paths:
        with open(path, newline="", encoding="utf-8") as f:
            segment = 0
            for r in csv.DictReader(f):
                key = "%s/%s" % (r.get("device", "?"), r.get("session", "?"))
                devices.setdefault(key, [])
                events.setdefault(key, [])
                if r.get("kind") == "event":
                    note = r.get("note", "")
                    events[key].append(note)
                    if note.startswith(DISTURB_PREFIXES):
                        segment += 1
                    continue
                err = fnum(r.get("errorMs"))
                t = fnum(r.get("serverNowMs"))
                d = fnum(r.get("derivedMs"))
                if err is None or t is None or d is None:
                    continue
                playing = r.get("playerState") == "1" and r.get("roomStatus") == "playing" and d >= 0
                devices[key].append({
                    "t": t,
                    "err": err,
                    "playing": playing,
                    "steady": playing and r.get("steady") == "1",
                    "video": r.get("videoId", ""),
                    "ver": r.get("roomVersion", ""),
                    "seg": segment,
                    "offset": fnum(r.get("clockOffsetMs")),
                    "rtt": fnum(r.get("clockRttMs")),
                })
    for key in devices:
        devices[key].sort(key=lambda s: s["t"])
    return devices, events


def stats_line(vals):
    s = sorted(vals)
    if not s:
        return "n=0"
    return "n=%d  p50=%.0f  p95=%.0f  p99=%.0f  max=%.0f ms" % (
        len(s), percentile(s, .5), percentile(s, .95), percentile(s, .99), s[-1])


def within(vals, tol):
    return 100.0 * sum(1 for v in vals if v <= tol) / len(vals) if vals else float("nan")


def per_device(key, samples, events):
    playing = [abs(s["err"]) for s in samples if s["playing"]]
    steady = [abs(s["err"]) for s in samples if s["steady"]]
    offsets = [s["offset"] for s in samples if s["offset"] is not None]
    rtts = [s["rtt"] for s in samples if s["rtt"] is not None]
    dur = (samples[-1]["t"] - samples[0]["t"]) / 60000.0 if samples else 0
    count = lambda p: sum(1 for e in events if e.startswith(p))
    print("\n== %s  (%.1f min of samples)" % (key, dur))
    print("  |error| steady : " + stats_line(steady))
    print("  |error| all    : " + stats_line(playing))
    if offsets:
        print("  clock offset   : %.1f .. %.1f ms (spread %.1f ms), min-RTT median %.1f ms" % (
            min(offsets), max(offsets), max(offsets) - min(offsets), sorted(rtts)[len(rtts) // 2] if rtts else float("nan")))
    print("  corrections    : %d hard seeks, %d escalated seeks, %d defers, %d nudges, %d rate-snapped, %d sync:degraded" % (
        count("seek-hard"), count("seek-escalated"), count("defer"), count("nudge"), count("rate-snapped"), count("sync:degraded")))
    landings = [e for e in events if e.startswith("seek-landing")]
    if landings:
        print("  last seek landings: " + "; ".join(e.split(": ", 1)[-1] for e in landings[-3:]))
    other = [e for e in events if e.startswith(("gesture-failed", "player-error", "visibility"))]
    if other:
        print("  notable events : %d (first: %s)" % (len(other), other[0]))


def align(a, b, max_gap):
    """Interpolate b's error at each of a's sample times. Returns list of tuples."""
    bt = [s["t"] for s in b]
    out = []
    for sa in a:
        if not sa["playing"]:
            continue
        i = bisect.bisect_right(bt, sa["t"])
        if i == 0 or i >= len(b):
            continue
        b0, b1 = b[i - 1], b[i]
        if not (b0["playing"] and b1["playing"]):
            continue
        if b1["t"] - b0["t"] > max_gap or b0["seg"] != b1["seg"]:
            continue
        if not (b0["video"] == b1["video"] == sa["video"] and b0["ver"] == b1["ver"] == sa["ver"]):
            continue
        f = (sa["t"] - b0["t"]) / (b1["t"] - b0["t"]) if b1["t"] > b0["t"] else 0.0
        eb = b0["err"] + (b1["err"] - b0["err"]) * f
        steady = sa["steady"] and b0["steady"] and b1["steady"]
        out.append((sa["t"], sa["err"], eb, eb - sa["err"], steady))
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("inputs", nargs="+", help="CSV files and/or folders of CSVs")
    ap.add_argument("--max-gap-ms", type=float, default=600.0,
                    help="max spacing of the two bracketing samples used for interpolation (default 600)")
    ap.add_argument("--out", help="write the aligned series of the first pair to this CSV")
    args = ap.parse_args()

    paths = []
    for p in args.inputs:
        paths.extend(sorted(glob.glob(os.path.join(p, "*.csv"))) if os.path.isdir(p) else [p])
    if not paths:
        sys.exit("no CSV files found")
    devices, events = load(paths)
    keys = [k for k in devices if devices[k]]
    print("Loaded %d file(s), %d device session(s): %s" % (len(paths), len(keys), ", ".join(keys)))
    for k in keys:
        per_device(k, devices[k], events[k])

    if len(keys) < 2:
        print("\nNeed two device sessions for cross-device divergence.")
        return
    first = True
    for i in range(len(keys)):
        for j in range(i + 1, len(keys)):
            ka, kb = keys[i], keys[j]
            al = align(devices[ka], devices[kb], args.max_gap_ms)
            div_all = [abs(x[3]) for x in al]
            div_steady = [abs(x[3]) for x in al if x[4]]
            signed = [x[3] for x in al if x[4]] or [x[3] for x in al]
            span = (al[-1][0] - al[0][0]) / 60000.0 if al else 0
            print("\n== divergence %s vs %s  (%.1f min overlapping)" % (ka, kb, span))
            print("  |divergence| steady : " + stats_line(div_steady))
            print("  |divergence| all    : " + stats_line(div_all))
            if signed:
                print("  mean signed (steady): %+.1f ms  (positive = %s ahead)" % (sum(signed) / len(signed), ka.split("/")[0]))
            for tol in (30, 100, 250):
                print("  within %3d ms        : steady %.1f%%   all %.1f%%" % (tol, within(div_steady, tol), within(div_all, tol)))
            if args.out and first:
                with open(args.out, "w", newline="", encoding="utf-8") as f:
                    w = csv.writer(f)
                    w.writerow(["serverNowMs", "errorA", "errorB_interp", "divergenceMs", "steady"])
                    for x in al:
                        w.writerow(["%.1f" % x[0], "%.1f" % x[1], "%.1f" % x[2], "%.1f" % x[3], int(x[4])])
                print("  aligned series written to " + args.out)
            first = False
    print("\nRecord the steady p95 (and p99) in TDD section 3.5 as YouTubeIframeAdapter.syncToleranceMs evidence.")


if __name__ == "__main__":
    main()
