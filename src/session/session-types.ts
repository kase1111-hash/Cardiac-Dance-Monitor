/**
 * Session data types — per SPEC Section 7.
 */

/** Which data source recorded a session (mirrors DataSourceType). */
export type SessionSource = 'simulated' | 'ble_innovo' | 'camera';

/** One row per detected beat for research-grade raw export. */
export interface RawBeat {
  timestamp_ms: number;
  ppi_ms: number;
  source: 'simulated' | 'ble_ppg' | 'camera' | 'ble_hr';
  raw_ppg: number | null;
  spo2: number | null;
  device_bpm: number | null;
  kappa: number;
  gini: number;
  spread: number;
  dance: string;
  /**
   * The dance's match share (0-1): its share of summed inverse centroid
   * distances. Exported as `match_share_pct` — it is not a confidence.
   */
  confidence: number;
  baseline_distance: number | null;
  trail_length: number;
}

/** Max raw beats per session (~2.5 hours at 70 BPM). */
export const RAW_BEAT_CAP = 10_000;

export interface Session {
  id: string;
  startTime: number;
  endTime: number;
  /**
   * Data source that recorded the session. Absent on sessions saved before
   * it was recorded — use sessionSourceOf(), which falls back to the beats.
   */
  source?: SessionSource;
  dominantDance: string;
  beatCount: number;
  changeEvents: {
    timestamp: number;
    level: 'notice' | 'alert';
    distance: number;
    danceBefore: string;
    danceAfter: string;
  }[];
  danceTransitions: {
    timestamp: number;
    from: string;
    to: string;
  }[];
  summaryStats: {
    bpmMean: number;
    kappaMedian: number;
    giniMean: number;
  };
  /** Per-beat raw data for research export. Optional for backward compat. */
  rawBeats?: RawBeat[];
  /** Number of raw beats stored for this session (index rows carry only this). */
  rawBeatCount?: number;
}
