/**
 * Beat extraction on physiologically shaped pulses, delivered the way the
 * real sensors deliver them.
 *
 * Every earlier PPG test drew pulses as one upright Gaussian bump with exact
 * timestamps, and every one passed while the real-data replay (PhysioNet
 * pulse-transit-time-ppg, 22 people) showed two defects:
 *
 *  1. Camera: the raw red mean DIPS with each pulse. Read unflipped, beat
 *     detection tracked the flat end-of-diastole plateau — intervals off by
 *     tens to hundreds of ms and ~25% phantom beats.
 *  2. Innovo: samples were timed by their arrival in JS. Bluetooth batching
 *     and render stalls then doubled the beat-interval error.
 *
 * The waveform model is in ./helpers/realistic-ppg.ts. Thresholds were set
 * from runs of both the old and the fixed code: the old behaviour misses
 * them by an order of magnitude.
 */
import { PPGProcessor } from '../camera/ppg-processor';
import { BLEPPGHandler } from '../ble/ble-ppg-handler';
import { SampleClock, CLOCK_RESYNC_AFTER_MS } from '../ble/sample-clock';
import { createCameraPPGProcessor, VALIDATION_PEAKS } from '../hooks/use-camera-ppg';
import {
  sinusBeats, cameraFrames, oximeterSamples, BleDelivery, scoreIntervals, sd, lcg,
} from './helpers/realistic-ppg';

const SEEDS = [1, 2, 3, 4, 5];
const maxAbs = (xs: number[]) => Math.max(...xs.map(Math.abs));
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Run camera frames through a processor the way useCameraPPG does. */
function runCamera(proc: PPGProcessor, seed: number) {
  const beats = sinusBeats(90, seed);
  const emitted: { ppi: number; at: number }[] = [];
  let now = 0;
  proc.onPPI = ppi => {
    if (proc.getConsecutivePeakCount() >= VALIDATION_PEAKS) emitted.push({ ppi, at: now });
  };
  for (const f of cameraFrames(beats, seed)) {
    now = f.t;
    proc.processFrame(f.red, f.t);
  }
  return scoreIntervals(emitted, beats);
}

interface BleRun {
  rateHz?: number;
  connIntervalMs?: number;
  renderMs?: number;
  /** Device-time window whose samples are never delivered. */
  lose?: [number, number];
  /** Freeze the JS thread at this device time, for this long. */
  freeze?: [number, number];
}

/**
 * Innovo samples -> realistic phone delivery -> BLEPPGHandler, as
 * use-innovo-pulse-ox does it: each packet is handed over with Date.now()
 * on arrival, and the Monitor re-renders (blocking JS) after every beat.
 */
function runInnovo(seed: number, opts: BleRun = {}) {
  const { rateHz = 28, connIntervalMs = 45, renderMs = 40 } = opts;
  const beats = sinusBeats(120, seed);
  const net = new BleDelivery(seed, connIntervalMs);
  const handler = new BLEPPGHandler(28);
  const emitted: { ppi: number; at: number }[] = [];
  let genT = 0;
  let fired = false;
  handler.onPPI = ppi => { emitted.push({ ppi, at: genT }); fired = true; };
  for (const s of oximeterSamples(beats, rateHz)) {
    genT = s.t;
    fired = false;
    if (opts.lose && s.t >= opts.lose[0] && s.t < opts.lose[1]) continue;
    if (opts.freeze && s.t >= opts.freeze[0] && s.t < opts.freeze[0] + 40) {
      net.busy(opts.freeze[0] + opts.freeze[1]);
    }
    const arrival = net.arrival(s.t);
    handler.handleNotification(Uint8Array.of(0x01, s.value), arrival);
    if (fired) net.busy(arrival + renderMs);
  }
  return { ...scoreIntervals(emitted, beats), rateHz: handler.estimatedSampleRateHz };
}

describe('camera PPG on a realistic fingertip pulse', () => {
  test('recovers every beat interval to within a few ms', () => {
    for (const seed of SEEDS) {
      const r = runCamera(createCameraPPGProcessor(), seed);
      expect(r.coverage).toBeGreaterThan(0.95);
      expect(r.extra).toBe(0);
      expect(sd(r.errors)).toBeLessThan(6);
      expect(maxAbs(r.errors)).toBeLessThan(20);
    }
  });

  test('regression guard: the unflipped signal fabricates beats and variability', () => {
    // What the camera path did before inversion. If this ever passes the
    // accuracy bar, the test signal no longer captures the real failure.
    for (const seed of SEEDS) {
      const r = runCamera(new PPGProcessor(30, { minAmplitude: 1.5 }), seed);
      expect(r.extra).toBeGreaterThanOrEqual(10);
      expect(sd(r.errors)).toBeGreaterThan(25);
    }
  });
});

describe('Innovo PPG through realistic Bluetooth delivery', () => {
  test.each([15, 30, 45])(
    'intervals stay at device-clock accuracy with a %i ms connection interval and render stalls',
    ci => {
      for (const seed of SEEDS) {
        const r = runInnovo(seed, { connIntervalMs: ci });
        expect(r.coverage).toBeGreaterThan(0.95);
        expect(r.extra).toBe(0);
        // Arrival-time stamping measured ~21 ms SD and up to ~50 ms here.
        expect(sd(r.errors)).toBeLessThan(4);
        expect(maxAbs(r.errors)).toBeLessThan(15);
      }
    },
  );

  test.each([27.2, 28.9])('learns a device rate of %f Hz instead of assuming 28', rate => {
    for (const seed of [1, 2]) {
      const r = runInnovo(seed, { rateHz: rate });
      expect(Math.abs(r.rateHz - rate)).toBeLessThan(0.05);
      expect(Math.abs(mean(r.errors))).toBeLessThan(1);
      expect(maxAbs(r.errors)).toBeLessThan(20);
    }
  });

  test('a 1.5 s link stall delivered as a burst fabricates no interval', () => {
    for (const seed of [1, 2, 3]) {
      const r = runInnovo(seed, { connIntervalMs: 30, freeze: [30000, 1500] });
      expect(r.coverage).toBeGreaterThan(0.9);
      // Arrival-time stamping produced intervals up to ~500 ms off here.
      expect(maxAbs(r.errors)).toBeLessThan(15);
    }
  });

  test('a second of lost samples fabricates no interval', () => {
    for (const seed of [1, 2, 3]) {
      const r = runInnovo(seed, { connIntervalMs: 30, lose: [30000, 31000] });
      expect(r.coverage).toBeGreaterThan(0.9);
      expect(maxAbs(r.errors)).toBeLessThan(15);
    }
  });
});

describe('SampleClock', () => {
  const PERIOD = 1000 / 28;

  test('regular arrivals pass through unchanged', () => {
    const clock = new SampleClock(28);
    for (let k = 0; k < 400; k++) {
      const { t, discontinuity } = clock.stamp(5000 + k * PERIOD);
      expect(discontinuity).toBe(false);
      expect(Math.abs(t - (5000 + k * PERIOD))).toBeLessThan(1e-6);
    }
  });

  test('batched, jittered arrivals become evenly spaced samples', () => {
    const clock = new SampleClock(28);
    const net = new BleDelivery(9, 45);
    const devicePeriod = 1000 / 27.6;
    const stamps: number[] = [];
    for (let k = 0; k < 28 * 30; k++) stamps.push(clock.stamp(net.arrival(k * devicePeriod)).t);
    const steps = stamps.slice(28 * 5).map((t, i, a) => (i === 0 ? null : t - a[i - 1]))
      .filter((d): d is number => d !== null);
    // Arrivals step by 0 or 45 ms; the stamps step by the device period.
    expect(sd(steps)).toBeLessThan(0.01);
    expect(Math.abs(mean(steps) - devicePeriod)).toBeLessThan(0.01);
    expect(Math.abs(clock.sampleRateHz - 27.6)).toBeLessThan(0.05);
    expect(clock.rateLocked).toBe(true);
  });

  test('a stall flags one discontinuity and keeps the clock', () => {
    const clock = new SampleClock(28);
    for (let k = 0; k < 280; k++) clock.stamp(k * PERIOD);
    // 1.2 s freeze: the next 34 samples arrive together at its end.
    const flags: boolean[] = [];
    const stamps: number[] = [];
    for (let k = 280; k < 314; k++) {
      const s = clock.stamp(314 * PERIOD + (k - 280) * 0.2);
      flags.push(s.discontinuity);
      stamps.push(s.t);
    }
    for (let k = 314; k < 400; k++) {
      const s = clock.stamp(k * PERIOD);
      flags.push(s.discontinuity);
      stamps.push(s.t);
    }
    expect(flags.filter(Boolean).length).toBe(1);
    // Queued samples keep device timing, not their bunched arrival times.
    expect(Math.abs(stamps[stamps.length - 1] - 399 * PERIOD)).toBeLessThan(1);
  });

  test('persistently late arrivals mean lost samples: the clock re-anchors', () => {
    const clock = new SampleClock(28);
    for (let k = 0; k < 280; k++) clock.stamp(k * PERIOD);
    // Samples 280..307 (1 s) never arrive.
    const flagged: number[] = [];
    let last = 0;
    for (let k = 308; k < 420; k++) {
      const arrival = k * PERIOD;
      const s = clock.stamp(arrival);
      if (s.discontinuity) flagged.push(arrival);
      last = s.t;
    }
    expect(flagged.length).toBe(2); // the gap itself, then the re-anchor
    expect(flagged[1] - flagged[0]).toBeGreaterThanOrEqual(CLOCK_RESYNC_AFTER_MS);
    expect(Math.abs(last - 419 * PERIOD)).toBeLessThan(1);
  });

  test('random jitter never makes stamps go backwards', () => {
    const clock = new SampleClock(28);
    const rnd = lcg(5);
    let prev = -Infinity;
    for (let k = 0; k < 2000; k++) {
      const { t } = clock.stamp(k * PERIOD + rnd() * 30);
      expect(t).toBeGreaterThan(prev);
      prev = t;
    }
  });
});
