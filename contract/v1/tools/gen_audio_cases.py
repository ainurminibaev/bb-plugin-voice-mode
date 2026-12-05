#!/usr/bin/env python3
"""Writes the inputs of contract/v1/fixtures/audio/cases.json. Expected values come from the reference
TS core: UPDATE_VECTORS=1 npx vitest run core/ts/test/audio-vectors.test.ts
Run: python3 -I contract/v1/tools/gen_audio_cases.py"""
import json
import pathlib

OUT = pathlib.Path(__file__).resolve().parent.parent / "fixtures" / "audio" / "cases.json"
RATE = 24000
BLOCK = 128
FRAME = 480


def timeline(events, tail):
    """events: (arrival_sample, op). Renders whole blocks up to each arrival, then applies the op."""
    ops, now = [], 0
    for at, op in sorted(events, key=lambda e: e[0]):
        blocks = max(0, -(-(at - now) // BLOCK))
        if blocks:
            ops.append({"render": {"blocks": blocks}})
            now += blocks * BLOCK
        ops.append(op)
    ops.append({"render": {"blocks": tail // BLOCK}})
    return ops


def push(seed, pts, n=FRAME):
    return {"push": {"seed": seed, "n": n, "pts": pts}}


def steady():
    ev = [(i * FRAME + 2400, push(i + 1, i * FRAME)) for i in range(50)]
    ev.append((50 * FRAME + 2400, {"end": {"pts": 50 * FRAME}}))
    return timeline(ev, RATE)


def jitter_pause_resume():
    ev = []
    for i in range(40):
        ev.append((i * FRAME + 1200 + (i * 7919) % 1700, push(100 + i, i * FRAME)))
    ev.append((40 * FRAME + 1300, {"end": {"pts": 40 * FRAME}}))
    base = 40 * FRAME + RATE
    for j in range(20):
        ev.append((base + j * FRAME + 1200 + (j * 104729) % 900, push(200 + j, base + j * FRAME)))
    return timeline(ev, RATE)


def late_and_duplicate():
    ev = [(i * FRAME + 2400, push(300 + i, i * FRAME)) for i in range(30)]
    ev.append((20 * FRAME + 2500, push(305, 5 * FRAME)))       # long behind the playhead
    ev.append((21 * FRAME + 2500, push(318, 18 * FRAME + 100)))  # overlaps queued audio
    ev.append((30 * FRAME + 2400, {"end": {"pts": 30 * FRAME - 100}}))  # marker before lastEnd
    return timeline(ev, RATE // 2)


def underrun():
    ev = [(i * FRAME + 2400, push(400 + i, i * FRAME)) for i in range(20)]
    ev += [(20 * FRAME + 2400 + 12000 + i * 60, push(420 + i, (20 + i) * FRAME)) for i in range(20)]
    ev.append((40 * FRAME + 2400 + 12000, {"end": {"pts": 40 * FRAME}}))
    return timeline(ev, RATE)


def no_pts_burst():
    ev = [(1000 + i * 20, {"push": {"seed": 500 + i, "n": FRAME, "pts": None}}) for i in range(60)]
    ev.append((1000 + 60 * 20, {"end": {"pts": 0}}))  # ignored without pts
    return timeline(ev, 2 * RATE)


def flush_barge_in():
    ev = [(i * FRAME + 2400, push(600 + i, i * FRAME)) for i in range(40)]
    ev.append((15 * FRAME + 2500, {"flush": {}}))
    ev += [(25 * FRAME + 6000 + j * FRAME, push(650 + j, 60 * FRAME + j * FRAME)) for j in range(15)]
    return timeline(ev, RATE // 2)


def trim_backlog():
    ev = [(1200, push(700 + i, i * FRAME)) for i in range(200)]
    ev.append((1201, {"end": {"pts": 200 * FRAME}}))
    return timeline(ev, 2 * RATE)


def long_quiet_drift():
    # Two seconds of steady transit, then the base transit drops by 30 ms: bucket bookkeeping and target floor.
    ev = [(i * FRAME + 3000, push(800 + i, i * FRAME)) for i in range(150)]
    ev += [(i * FRAME + 2280, push(800 + i, i * FRAME)) for i in range(150, 300)]
    ev.append((300 * FRAME + 2280, {"end": {"pts": 300 * FRAME}}))
    return timeline(ev, RATE // 2)


def main():
    cases = {
        "jitter": [
            {"name": "steady-pts", "rate": RATE, "ops": steady()},
            {"name": "jitter-pause-resume", "rate": RATE, "ops": jitter_pause_resume()},
            {"name": "late-and-duplicate", "rate": RATE, "ops": late_and_duplicate()},
            {"name": "underrun", "rate": RATE, "ops": underrun()},
            {"name": "no-pts-burst", "rate": RATE, "ops": no_pts_burst()},
            {"name": "flush-barge-in", "rate": RATE, "ops": flush_barge_in()},
            {"name": "trim-backlog", "rate": RATE, "ops": trim_backlog()},
            {"name": "long-quiet-drift", "rate": RATE, "ops": long_quiet_drift()},
            {"name": "rate-16k", "rate": 16000, "ops": steady()},
        ],
        "pcm": [
            {"name": "encode-edges", "floats": [0, 0.5, -0.5, 1, -1, 1.5, -1.5, 0.99999, -0.00001, 0.000030517578125, -0.999]},
            {"name": "decode-edges", "hex": "0000ff7f008001000080ffff0040c0ff"},
            {"name": "decode-odd-length", "hex": "ff7f00"},
        ],
        "audibility": [
            {"name": "hold-0.35s", "hold": int(0.35 * RATE), "levels": [[0, 128], [0.01, 128], [0.003, 4096], [0.003, 4096], [0.0041, 128], [0.001, 8400], [0.001, 1], [0.02, 128]]},
        ],
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(cases, indent=1) + "\n")
    print({k: len(v) for k, v in cases.items()})


if __name__ == "__main__":
    main()
