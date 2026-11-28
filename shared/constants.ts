// shared/constants.ts (also mirrored in firmware/src/constants.h)

// Quality gating
export const PPI_MIN = 300;          // ms (200 BPM max)
export const PPI_MAX = 1500;         // ms (40 BPM min)
export const PPI_DEVIATION_MAX = 0.4; // 40% from running median = artifact
export const QUALITY_GOOD = 0.9;     // >90% acceptance rate
export const QUALITY_FAIR = 0.7;     // 70-90%
export const MIN_VALID_PPI = 20;     // in 30-beat window before torus computation

// Torus computation
export const TORUS_WINDOW = 60;      // beats in rolling window
export const KAPPA_WINDOW = 60;      // beats for κ median/Gini computation
export const DANCE_UPDATE_INTERVAL = 10; // beats between dance re-identification

// Dance centroids — fitted to the app's own SIMULATED rhythms, not to people.
// Each is the mean of 10 runs × 200 beats of one shared/simulator.ts scenario
// (nsr, chf, af, pvc) through the fixed-normalization toAngle(PPI_MIN,
// PPI_MAX) → mengerCurvature → gini/spread pipeline. The Sway has no
// simulator scenario; its centroid was set by hand. The `clinical` tags are
// the rhythms the Cardiac Torus papers associate with each dance — replaying
// real PhysioNet recordings through this pipeline showed the labels do not
// reliably identify them (see README "Validation status").
export const DANCE_CENTROIDS = [
  { name: 'The Waltz',     clinical: 'NSR', kappa: 7.7,  gini: 0.338, spread: 0.33 },
  { name: 'The Lock-Step', clinical: 'CHF', kappa: 33.3, gini: 0.306, spread: 0.04 },
  { name: 'The Sway',      clinical: 'SVA', kappa: 4.0,  gini: 0.400, spread: 1.0  },
  { name: 'The Mosh Pit',  clinical: 'AF',  kappa: 0.7,  gini: 0.305, spread: 2.35 },
  { name: 'The Stumble',   clinical: 'VA',  kappa: 0.5,  gini: 0.720, spread: 3.30 },
] as const;

// Normalization scales for distance computation
export const KAPPA_SCALE = 25;       // normalizes κ range
export const GINI_SCALE = 0.3;      // normalizes Gini range
export const SPREAD_SCALE = 2.0;    // normalizes spread range

// Confidence
export const CONFIDENCE_UNCERTAIN = 0.30; // below this: display "Uncertain"
export const CONFIDENCE_LOW = 0.50;       // below this: dim the label

// Baseline / Change detection
export const BASELINE_DURATION = 300;     // seconds (5 minutes) for initial baseline
export const BASELINE_MIN_BEATS = 200;    // minimum beats before baseline is valid
/**
 * Mahalanobis thresholds for notice / alert.
 *
 * SPEC says 2σ and 3σ. Those are one-dimensional intuitions, and this
 * distance has THREE degrees of freedom (κ, Gini, spread). Even for a
 * perfectly behaved 3-D standard normal, 26% of samples exceed 2 and 2.9%
 * exceed 3 — so the old thresholds flagged a quarter of all windows and
 * alerted on a few percent of them while nothing had changed. Long-run
 * replay confirmed it: hours of an UNCHANGED rhythm spent 30-40% of windows
 * at "notice", and reached "alert" roughly 1% of windows (~5% for AF).
 *
 * Recalibrated from the measured same-rhythm distribution rather than from
 * the idealized quantile, because the real tail is heavier than chi-3: the
 * baseline SDs are themselves estimated from ~35 overlapping windows, the
 * three features are correlated, and rhythms genuinely drift. Across
 * nsr/chf/af/pvc, 4 seeds, 20,000 beats each, replayed against their own
 * baselines:
 *
 *   p99  3.3 - 6.6      p99.9  4.0 - 9.0      max  4.2 - 9.1
 *
 * A rhythm that actually changed sits far outside that: against an NSR
 * baseline, CHF lands at ~42σ, AF at ~113σ, ventricular ectopy at ~165σ
 * (median window). NOTICE at 6 sits at the top of same-rhythm wander;
 * ALERT at 12 clears every same-rhythm maximum observed with ~30% headroom
 * and is still 3.5x below the nearest real change.
 *
 * A pure heart-RATE change is deliberately not enough to alert: NSR at 110
 * BPM against a 75 BPM baseline reaches only ~8σ. The rhythm's geometry is
 * what these features describe, and BPM is displayed on its own.
 */
export const CHANGE_NOTICE_SIGMA = 6;     // Mahalanobis distance for notice
export const CHANGE_ALERT_SIGMA = 12;     // Mahalanobis distance for alert
export const CHANGE_ALERT_SUSTAIN = 60;   // seconds sustained before alert fires

// Signal continuity
// No beats for this long = dropout. The pipeline must not pair beats across
// the gap (spurious torus geometry), and the UI greys out as "signal lost".
export const SIGNAL_GAP_MS = 5000;

// Display
export const TORUS_DISPLAY_POINTS = 60;   // max points shown on torus
export const MINI_TORUS_SIZE = 32;        // pixels (Tier 2 OLED)
