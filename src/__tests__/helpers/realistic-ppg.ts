/**
 * Physiologically shaped synthetic PPG for tests.
 *
 * The older PPG tests drew every pulse as a single upright Gaussian bump.
 * Real fingertip pulses are not like that, and the difference broke beat
 * detection on real recordings while every synthetic test passed:
 *
 *  - Each pulse is a sharp systolic wave followed by a broad diastolic
 *    (reflected) wave of similar height.
 *  - A camera sees the pulse UPSIDE DOWN: more blood absorbs more light, so
 *    the fingertip gets darker at systole.
 *
 * The two-wave shape is the median of fits to the averaged beat of 22
 * healthy adults in PhysioNet's Pulse Transit Time PPG Dataset (Mehrgardt et
 * al., ODbL 1.0): systolic wave at R+325 ms (sd 58 ms), diastolic wave at
 * R+545 ms (sd 135 ms) with 0.86x its height. Only these fitted parameters
 * are used here, not the recordings.
 */

/** Deterministic pseudo-random generator so runs are reproducible. */
export function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** Delay from beat (R-peak) to the systolic peak of the finger pulse. */
export const SYSTOLIC_DELAY_MS = 325;

/**
 * Beat times (ms) of a sinus rhythm: mean interval, breathing modulation
 * (period ~5 beats) and random beat-to-beat variation.
 */
export function sinusBeats(
  count: number,
  seed: number,
  { meanMs = 800, rsaMs = 35, jitterMs = 30, startMs = 1000 } = {},
): number[] {
  const rnd = lcg(seed);
  const out: number[] = [];
  let t = startMs;
  for (let i = 0; i < count; i++) {
    t += meanMs + rsaMs * Math.sin((2 * Math.PI * i) / 5) + (rnd() - 0.5) * jitterMs;
    out.push(t);
  }
  return out;
}

/** Arterial blood volume at time t (arbitrary units, ~0..1.3). */
export function bloodVolume(tMs: number, beats: number[]): number {
  let v = 0;
  for (const b of beats) {
    const d = tMs - b;
    if (d < -400 || d > 1400) continue;
    v += 0.72 * Math.exp(-0.5 * ((d - SYSTOLIC_DELAY_MS) / 58) ** 2)
      + 0.62 * Math.exp(-0.5 * ((d - 545) / 135) ** 2);
  }
  return v;
}

/**
 * Camera frames: the red mean of a torch-lit fingertip. The pulse is a dip
 * of ~4 units on a bright level, plus breathing drift and sensor noise.
 * Frame times are exact (VisionCamera reports native capture timestamps).
 */
export function cameraFrames(
  beats: number[],
  seed: number,
  { fps = 30, amplitude = 4, noise = 0.3 } = {},
): { t: number; red: number }[] {
  const rnd = lcg(seed + 7919);
  const frames: { t: number; red: number }[] = [];
  const end = beats[beats.length - 1] - 1000;
  for (let t = 0; t < end; t += 1000 / fps) {
    const red = 200 - amplitude * bloodVolume(t, beats)
      + 1.5 * Math.sin((2 * Math.PI * 0.25 * t) / 1000)
      + (rnd() - 0.5) * noise;
    frames.push({ t, red });
  }
  return frames;
}

/**
 * Innovo-style samples: an upright pleth (peak = systole) quantized to the
 * 8-bit range the device sends, at the device's own sample rate. `t` is
 * when the device generated the sample.
 */
export function oximeterSamples(beats: number[], rateHz: number): { t: number; value: number }[] {
  const out: { t: number; value: number }[] = [];
  const end = beats[beats.length - 1] - 1000;
  for (let k = 0; ; k++) {
    const t = (k * 1000) / rateHz;
    if (t >= end) break;
    const v = bloodVolume(t, beats) + 0.1 * Math.sin((2 * Math.PI * 0.25 * t) / 1000);
    out.push({ t, value: Math.max(1, Math.min(254, Math.round(40 + 140 * v))) });
  }
  return out;
}

/**
 * When each notification reaches JS (Date.now()), as on a phone: the radio
 * holds a notification until the next connection event, the stack adds a
 * few ms, and the JS thread may be busy (e.g. re-rendering after a beat).
 */
export class BleDelivery {
  private readonly rnd: () => number;
  private readonly phase: number;
  private busyUntil = -Infinity;
  private last = -Infinity;

  constructor(seed: number, private readonly connIntervalMs: number) {
    this.rnd = lcg(seed + 104729);
    this.phase = this.rnd() * connIntervalMs;
  }

  /** Arrival time of a notification generated at `genMs`. */
  arrival(genMs: number): number {
    const ci = this.connIntervalMs;
    const event = Math.ceil((genMs + 0.5 - this.phase) / ci) * ci + this.phase;
    let t = event + 1 + this.rnd() * 3;
    if (t < this.busyUntil) t = this.busyUntil + this.rnd() * 0.3;
    t = Math.floor(t);
    if (t < this.last) t = this.last;
    this.last = t;
    return t;
  }

  /** Block the JS thread until `untilMs` (notifications queue meanwhile). */
  busy(untilMs: number): void {
    this.busyUntil = Math.max(this.busyUntil, untilMs);
  }
}

export interface IntervalScore {
  /** Emitted interval minus the true interval it measured, per beat (ms). */
  errors: number[];
  /** Share of true beats (within the emitted span) that got an interval. */
  coverage: number;
  /** Emitted intervals that did not correspond to a distinct beat. */
  extra: number;
}

/**
 * Score emitted beat intervals against the truth. `at` is the true time of
 * the sample that produced each interval; it is matched to the nearest true
 * systolic peak, whose preceding interval is the one it should have measured.
 */
export function scoreIntervals(
  emitted: { ppi: number; at: number }[],
  beats: number[],
): IntervalScore {
  const peaks = beats.map(b => b + SYSTOLIC_DELAY_MS);
  const errors: number[] = [];
  const seen = new Set<number>();
  let extra = 0;
  for (const e of emitted) {
    let j = 0;
    for (let i = 1; i < peaks.length; i++) {
      if (Math.abs(peaks[i] - e.at) < Math.abs(peaks[j] - e.at)) j = i;
    }
    if (j < 1 || seen.has(j) || Math.abs(peaks[j] - e.at) > 250) { extra++; continue; }
    seen.add(j);
    errors.push(e.ppi - (beats[j] - beats[j - 1]));
  }
  if (emitted.length === 0) return { errors, coverage: 0, extra };
  const first = emitted[0].at;
  const last = emitted[emitted.length - 1].at;
  const expected = peaks.filter(p => p >= first - 250 && p <= last + 250).length;
  return { errors, coverage: seen.size / Math.max(1, expected), extra };
}

/** Standard deviation (population). */
export function sd(values: number[]): number {
  if (values.length === 0) return 0;
  const m = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((a, b) => a + (b - m) ** 2, 0) / values.length);
}
