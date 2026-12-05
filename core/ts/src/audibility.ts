// Output quieter than AUDIBLE_RMS (about -48 dBFS) for AUDIBLE_HOLD seconds
// counts as the assistant having stopped speaking. Same rule in both cores.
export const AUDIBLE_RMS = 0.004;
export const AUDIBLE_HOLD = 0.35;

/** Tracks whether playback is audible, with a hold so word gaps don't flicker. */
// Self-contained: the web port loads its source into an AudioWorklet.
export class Audibility {
  audible = false;
  quiet = 0;
  hold: number;
  threshold: number;
  constructor(holdSamples: number, threshold: number) {
    this.hold = holdSamples;
    this.threshold = threshold;
  }
  /** Returns true when the state changed. */
  update(level: number, samples: number): boolean {
    if (level > this.threshold) {
      this.quiet = 0;
      if (this.audible) return false;
      this.audible = true;
      return true;
    }
    this.quiet += samples;
    if (!this.audible || this.quiet < this.hold) return false;
    this.audible = false;
    return true;
  }
}
