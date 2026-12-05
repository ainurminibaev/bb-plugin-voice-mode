// Audio vectors shared with core/jvm: contract/v1/fixtures/audio/cases.json.
// Inputs are generated from integer seeds, so both runtimes build bit-identical frames.
// UPDATE_VECTORS=1 rewrites the expected values from this (reference) implementation.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { JitterBuffer } from "../src/jitter";
import { Audibility } from "../src/audibility";
import { float32FromPcm16, pcm16FromFloat32 } from "../src/pcm";

const FILE = join(__dirname, "../../../contract/v1/fixtures/audio/cases.json");
const BLOCK = 128;

type Op =
  | { push: { seed: number; n: number; pts: number | null; amp?: number } }
  | { end: { pts: number } }
  | { flush: Record<string, never> }
  | { render: { blocks: number } }
  | { advance: { samples: number } };

type JitterCase = { name: string; rate: number; ops: Op[]; expect?: Record<string, unknown> };
type Cases = {
  jitter: JitterCase[];
  pcm: Array<{ name: string; floats?: number[]; hex?: string; expect?: Record<string, unknown> }>;
  audibility: Array<{ name: string; hold: number; levels: Array<[number, number]>; expect?: { changes: number[] } }>;
};

/** LCG noise in [-amp, amp): integer state, exact in IEEE doubles on every runtime. */
export function noise(seed: number, n: number, amp = 0.5): Float32Array {
  const out = new Float32Array(n);
  let x = seed >>> 0;
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = (((x >>> 16) - 32768) / 32768) * amp;
  }
  return out;
}

function fnv(hash: number, out: Float32Array): number {
  for (let i = 0; i < out.length; i++) {
    const q = Math.max(-32768, Math.min(32767, Math.round(out[i] * 32768))) & 0xffff;
    hash = Math.imul(hash ^ (q & 0xff), 16777619) >>> 0;
    hash = Math.imul(hash ^ (q >>> 8), 16777619) >>> 0;
  }
  return hash;
}

function runJitter(c: JitterCase) {
  const jb = new JitterBuffer(c.rate);
  let now = 0;
  let hash = 0x811c9dc5;
  let blocks = 0;
  let audibleBlocks = 0;
  const out = new Float32Array(BLOCK);
  for (const op of c.ops) {
    if ("push" in op) jb.push(noise(op.push.seed, op.push.n, op.push.amp ?? 0.5), op.push.pts, now);
    else if ("end" in op) jb.end(op.end.pts, now);
    else if ("flush" in op) jb.flush();
    else if ("advance" in op) now += op.advance.samples;
    else
      for (let b = 0; b < op.render.blocks; b++) {
        jb.render(out, now);
        hash = fnv(hash, out);
        if (jb.level > 0.004) audibleBlocks++;
        now += BLOCK;
        blocks++;
      }
  }
  return { hash: hash.toString(16).padStart(8, "0"), blocks, audibleBlocks, target: jb.target, state: jb.state, stats: { ...jb.stats } };
}

function runPcm(c: Cases["pcm"][number]) {
  if (c.floats) {
    const bytes = pcm16FromFloat32(Float32Array.from(c.floats));
    return { hex: Buffer.from(bytes).toString("hex") };
  }
  const floats = float32FromPcm16(Uint8Array.from(Buffer.from(c.hex!, "hex")));
  return { floats: Array.from(floats) };
}

function runAudibility(c: Cases["audibility"][number]) {
  const gate = new Audibility(c.hold, 0.004);
  const changes: number[] = [];
  c.levels.forEach(([level, samples], i) => {
    if (gate.update(level, samples)) changes.push(i);
  });
  return { changes };
}

const cases = JSON.parse(readFileSync(FILE, "utf8")) as Cases;

if (process.env.UPDATE_VECTORS === "1") {
  for (const c of cases.jitter) c.expect = runJitter(c);
  for (const c of cases.pcm) c.expect = runPcm(c);
  for (const c of cases.audibility) c.expect = runAudibility(c);
  writeFileSync(FILE, JSON.stringify(cases, null, 1) + "\n");
}

describe("contract v1 audio vectors (ts core)", () => {
  for (const c of cases.jitter) it(`jitter: ${c.name}`, () => expect(runJitter(c)).toEqual(c.expect));
  for (const c of cases.pcm) it(`pcm: ${c.name}`, () => expect(runPcm(c)).toEqual(c.expect));
  for (const c of cases.audibility) it(`audibility: ${c.name}`, () => expect(runAudibility(c)).toEqual(c.expect));
  it("keeps the web client's jitter buffer identical to the core copy until the web shell moves to the core", () => {
    const root = readFileSync(join(__dirname, "../../../jitter.ts"), "utf8");
    const core = readFileSync(join(__dirname, "../src/jitter.ts"), "utf8");
    expect(core).toBe(root);
  });
});
