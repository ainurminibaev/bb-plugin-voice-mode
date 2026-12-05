// PCM16LE mono codec shared by both cores (contract section 8).

export function float32FromPcm16(bytes: Uint8Array): Float32Array {
  const n = Math.floor(bytes.length / 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = bytes[2 * i] | (bytes[2 * i + 1] << 8);
    if (s >= 0x8000) s -= 0x10000;
    out[i] = s / 0x8000;
  }
  return out;
}

export function pcm16FromFloat32(input: Float32Array): Uint8Array {
  const out = new Uint8Array(input.length * 2);
  for (let i = 0; i < input.length; i++) {
    const x = Math.max(-1, Math.min(1, input[i]));
    const s = Math.trunc(x < 0 ? x * 0x8000 : x * 0x7fff) & 0xffff;
    out[2 * i] = s & 0xff;
    out[2 * i + 1] = s >> 8;
  }
  return out;
}

/** Root mean square of a block, as the web mic meter computes it. */
export function rms(input: Float32Array): number {
  let energy = 0;
  for (let i = 0; i < input.length; i++) {
    const x = Math.max(-1, Math.min(1, input[i]));
    energy += x * x;
  }
  return input.length ? Math.sqrt(energy / input.length) : 0;
}
