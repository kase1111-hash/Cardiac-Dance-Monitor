/**
 * Sample clock — reconstructs the oximeter's own sample timing from the
 * times its notifications reach JavaScript.
 *
 * The Innovo emits one raw PPG sample every ~36 ms, but its packets carry no
 * timestamp or sequence number. Stamping each sample with Date.now() on
 * arrival folded transport delays into every beat interval: Bluetooth holds
 * notifications until the next connection event (7.5–50 ms apart), and the
 * JS thread is busy re-rendering the Monitor after every beat. Replaying real
 * finger PPG (22 people, PhysioNet pulse-transit-time-ppg) through the
 * handler, that doubled the beat-interval error (SD 10.6 ms with the device's
 * sample clock, 16–22 ms with arrival times at 30–45 ms connection
 * intervals) — and beat-to-beat precision of a few ms is exactly what the
 * curvature features depend on.
 *
 * Model: sample k was generated at t0 + k·P. Each stamp advances the previous
 * one by P, so transport jitter never reaches the timestamps. P is the
 * least-squares slope of arrival time against sample index over the last
 * minute of normally-flowing samples (transport delay is a roughly constant
 * offset, so it does not bias the slope); until enough samples exist, the
 * nominal rate is used. The stamps drift freely relative to the phone clock —
 * harmless, because only differences between them (beat intervals) are used.
 *
 * Discontinuities: a sample arriving far later than the clock predicts means
 * the link stalled (samples queued, delivered in a burst — the clock is still
 * right) or samples were lost (the clock is now behind). Which one is only
 * clear later, so beat detection is restarted at once; if the lag persists,
 * samples were lost and the clock is re-anchored to arrival time. Either way
 * no beat interval is ever measured across the gap.
 */
import { debugLog } from '../../shared/debug';

export interface ClockStamp {
  /** Device-clock time of this sample, in ms. Only differences are meaningful. */
  t: number;
  /** Continuity with the previous sample is not trustworthy: restart beat detection. */
  discontinuity: boolean;
}

/** Seconds of samples used for the rate fit. */
const FIT_WINDOW_S = 60;
/** Seconds of samples needed before the fitted rate replaces the nominal one. */
const FIT_MIN_S = 2;
/** Refit roughly once per second. */
const REFIT_EVERY_S = 1;
/** Fitted rates further than this from nominal are rejected as implausible. */
const MAX_RATE_DEVIATION = 0.25;
/** Arrival this much later (or earlier) than predicted = stall or lost samples. */
export const CLOCK_JUMP_MS = 250;
/** Still that late after this much arrival time = samples were lost: re-anchor. */
export const CLOCK_RESYNC_AFTER_MS = 1000;
/**
 * Samples arriving further than this from prediction (the tail of a burst
 * after a stall, a long render) are timed normally but kept out of the rate
 * fit and the latency estimate, which they would otherwise bias.
 */
const FIT_OUTLIER_MS = 100;
/** Smoothing for the typical transport latency (arrival − predicted). */
const LATENCY_ALPHA = 0.05;

export class SampleClock {
  private readonly nominalPeriod: number;
  private readonly fitWindow: number;
  private readonly fitMin: number;
  private readonly refitEvery: number;

  private period: number;
  private last: number | null = null;
  private k = 0;
  private origin = 0;
  private latency = 0;
  private lateSince: number | null = null;
  private locked = false;

  // Ring buffer of (sample index, arrival − origin) for the rate fit.
  private readonly fitK: Float64Array;
  private readonly fitA: Float64Array;
  private fitHead = 0;
  private fitCount = 0;
  private sinceFit = 0;

  constructor(nominalHz: number) {
    this.nominalPeriod = 1000 / nominalHz;
    this.period = this.nominalPeriod;
    this.fitWindow = Math.max(8, Math.round(nominalHz * FIT_WINDOW_S));
    this.fitMin = Math.max(4, Math.round(nominalHz * FIT_MIN_S));
    this.refitEvery = Math.max(1, Math.round(nominalHz * REFIT_EVERY_S));
    this.fitK = new Float64Array(this.fitWindow);
    this.fitA = new Float64Array(this.fitWindow);
  }

  /** Timestamp the next sample, given when it reached JS. */
  stamp(arrivalMs: number): ClockStamp {
    if (this.last === null) {
      this.last = arrivalMs;
      this.origin = arrivalMs;
      this.k = 0;
      this.pushFit(0, 0);
      return { t: arrivalMs, discontinuity: false };
    }

    this.k++;
    let t = this.last + this.period;
    const lag = arrivalMs - t - this.latency;
    let discontinuity = false;

    if (lag > CLOCK_JUMP_MS) {
      if (this.lateSince === null) {
        // Stalled or lost — not knowable yet. Never measure a beat across it.
        this.lateSince = arrivalMs;
        discontinuity = true;
      } else if (arrivalMs - this.lateSince >= CLOCK_RESYNC_AFTER_MS) {
        // Still late a second later: samples were lost. Re-anchor.
        t = this.reanchor(arrivalMs);
        discontinuity = true;
      }
    } else if (lag < -CLOCK_JUMP_MS) {
      // Clock ran far ahead of arrivals (e.g. after re-anchoring mid-backlog).
      t = this.reanchor(arrivalMs);
      discontinuity = true;
    } else {
      this.lateSince = null;
      if (Math.abs(lag) <= FIT_OUTLIER_MS) {
        this.latency += LATENCY_ALPHA * (arrivalMs - t - this.latency);
        this.pushFit(this.k, arrivalMs - this.origin);
        if (++this.sinceFit >= this.refitEvery && this.fitCount >= this.fitMin) {
          this.sinceFit = 0;
          this.refit();
        }
      }
    }

    this.last = t;
    return { t, discontinuity };
  }

  /** Current estimate of the sample period, in ms. */
  get periodMs(): number {
    return this.period;
  }

  /** Current estimate of the device's sample rate, in Hz. */
  get sampleRateHz(): number {
    return 1000 / this.period;
  }

  /** True once the rate comes from the data rather than the nominal value. */
  get rateLocked(): boolean {
    return this.locked;
  }

  reset(): void {
    this.period = this.nominalPeriod;
    this.last = null;
    this.k = 0;
    this.origin = 0;
    this.latency = 0;
    this.lateSince = null;
    this.locked = false;
    this.clearFit();
  }

  private reanchor(arrivalMs: number): number {
    this.lateSince = null;
    this.clearFit();
    // Keep the period; restart the fit from here.
    this.origin = arrivalMs - this.latency;
    this.k = 0;
    this.pushFit(0, this.latency);
    return arrivalMs - this.latency;
  }

  private pushFit(k: number, a: number): void {
    this.fitK[this.fitHead] = k;
    this.fitA[this.fitHead] = a;
    this.fitHead = (this.fitHead + 1) % this.fitWindow;
    if (this.fitCount < this.fitWindow) this.fitCount++;
  }

  private clearFit(): void {
    this.fitHead = 0;
    this.fitCount = 0;
    this.sinceFit = 0;
  }

  /** Least-squares slope of arrival time against sample index. */
  private refit(): void {
    const n = this.fitCount;
    let sk = 0;
    let sa = 0;
    for (let i = 0; i < n; i++) {
      sk += this.fitK[i];
      sa += this.fitA[i];
    }
    const mk = sk / n;
    const ma = sa / n;
    let sxx = 0;
    let sxy = 0;
    for (let i = 0; i < n; i++) {
      const dk = this.fitK[i] - mk;
      sxx += dk * dk;
      sxy += dk * (this.fitA[i] - ma);
    }
    if (sxx <= 0) return;
    const slope = sxy / sxx;
    const ratio = slope / this.nominalPeriod;
    if (!Number.isFinite(slope) || Math.abs(ratio - 1) > MAX_RATE_DEVIATION) return;
    this.period = slope;
    if (!this.locked) {
      this.locked = true;
      debugLog(`BLE_CLOCK: device sample rate ≈ ${(1000 / slope).toFixed(2)} Hz`);
    }
  }
}
