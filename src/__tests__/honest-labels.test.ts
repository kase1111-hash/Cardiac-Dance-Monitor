/**
 * What the app claims about its own data:
 *  - the chosen data source survives a restart (it used to reset to the
 *    simulator — a convincing fake heartbeat — on every launch);
 *  - simulated sessions are labelled as simulated wherever they are shown
 *    or exported;
 *  - the dance card describes a nearest-shape match, not a "% confidence".
 */
import {
  loadSourcePreference, saveSourcePreference, DEFAULT_SOURCE_PREFERENCE,
  SOURCE_PREFERENCE_KEY,
} from '../context/source-preference';
import { danceCaption } from '../display/dance-caption';
import {
  sessionSourceOf, sessionSourceLabel, SIMULATED_SESSION_NOTICE,
} from '../session/session-source';
import { SessionExporter } from '../session/session-export';
import { beatLogger } from '../session/beat-logger';
import { MemoryStorage, type StorageAdapter } from '../session/session-store';
import type { Session, RawBeat } from '../session/session-types';
import type { DanceMatch } from '../../shared/types';

describe('data source preference', () => {
  test('a first launch starts on the simulator', async () => {
    expect(await loadSourcePreference(new MemoryStorage())).toEqual(DEFAULT_SOURCE_PREFERENCE);
    expect(DEFAULT_SOURCE_PREFERENCE.sourceType).toBe('simulated');
  });

  test('the chosen source and scenario survive a restart', async () => {
    const storage = new MemoryStorage();
    await saveSourcePreference(storage, { sourceType: 'ble_innovo', simulatedScenario: 'af' });
    expect(await loadSourcePreference(storage)).toEqual({ sourceType: 'ble_innovo', simulatedScenario: 'af' });
  });

  test('unknown or corrupt values fall back field by field', async () => {
    const storage = new MemoryStorage();
    await storage.setItem(SOURCE_PREFERENCE_KEY, JSON.stringify({ sourceType: 'ble', simulatedScenario: 'pvc' }));
    expect(await loadSourcePreference(storage)).toEqual({ sourceType: 'simulated', simulatedScenario: 'pvc' });
    await storage.setItem(SOURCE_PREFERENCE_KEY, '{not json');
    expect(await loadSourcePreference(storage)).toEqual(DEFAULT_SOURCE_PREFERENCE);
  });

  test('unreadable or unwritable storage never throws', async () => {
    const broken: StorageAdapter = {
      getItem: () => Promise.reject(new Error('cursor window')),
      setItem: () => Promise.reject(new Error('quota')),
    };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(loadSourcePreference(broken)).resolves.toEqual(DEFAULT_SOURCE_PREFERENCE);
    await expect(saveSourcePreference(broken, DEFAULT_SOURCE_PREFERENCE)).resolves.toBeUndefined();
    warn.mockRestore();
  });
});

function match(name: string, confidence: number, runnerUp = 'The Sway'): DanceMatch {
  return {
    name, confidence, runnerUp, runnerUpConfidence: 0.2,
    kappaMedian: 8, gini: 0.33, spread: 0.3, bpm: 72,
  };
}

describe('dance card wording', () => {
  const all = [
    danceCaption(null),
    danceCaption(match('The Waltz', 0.12)),
    danceCaption(match('The Waltz', NaN)),
    danceCaption(match('The Waltz', 0.41)),
    danceCaption(match('The Waltz', 0.86)),
  ];

  test('never shows a percentage or calls the match score a confidence', () => {
    for (const c of all) {
      const text = [c.title, c.detail, c.next ?? ''].join(' ');
      expect(text).not.toMatch(/%/);
      expect(text.toLowerCase()).not.toContain('confidence');
    }
  });

  test('says what the label is and that it is unvalidated', () => {
    const strong = danceCaption(match('The Waltz', 0.86));
    expect(strong.title).toBe('The Waltz');
    expect(strong.detail).toContain('Nearest of 5 reference shapes');
    expect(strong.detail).toContain('unvalidated');
    expect(strong.next).toBe('The Sway');
    expect(danceCaption(match('The Waltz', 0.41)).tier).toBe('weak');
  });

  test('a poor or missing match reads as uncertain, with no runner-up', () => {
    expect(danceCaption(match('The Waltz', 0.12))).toMatchObject({ tier: 'unclear', title: 'Uncertain', next: null });
    expect(danceCaption(match('The Waltz', NaN))).toMatchObject({ tier: 'unclear', title: 'Uncertain' });
    expect(danceCaption(null)).toMatchObject({ tier: 'none', detail: 'Waiting for data...' });
  });
});

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 'session-1700000000000',
    startTime: 1_700_000_000_000,
    endTime: 1_700_000_600_000,
    dominantDance: 'The Waltz',
    beatCount: 700,
    changeEvents: [],
    danceTransitions: [],
    summaryStats: { bpmMean: 72, kappaMedian: 7.9, giniMean: 0.33 },
    ...overrides,
  };
}

function beat(source: RawBeat['source']): RawBeat {
  return {
    timestamp_ms: 1_700_000_000_800, ppi_ms: 800, source, raw_ppg: null, spo2: null,
    device_bpm: null, kappa: 7.9, gini: 0.33, spread: 0.3, dance: 'The Waltz',
    confidence: 0.8, baseline_distance: null, trail_length: 20,
  };
}

describe('simulated sessions are labelled as simulated', () => {
  test('source comes from the session, or from its beats for older sessions', () => {
    expect(sessionSourceOf(session({ source: 'simulated' }))).toBe('simulated');
    expect(sessionSourceOf(session({ source: 'camera' }))).toBe('camera');
    expect(sessionSourceOf(session({ rawBeats: [beat('simulated')] }))).toBe('simulated');
    expect(sessionSourceOf(session({ rawBeats: [beat('ble_ppg')] }))).toBe('ble_innovo');
    expect(sessionSourceOf(session())).toBeNull();
    expect(sessionSourceLabel('simulated')).toContain('not a person');
  });

  test('the PDF report of a simulated session says so up front', () => {
    const html = SessionExporter.toHTML(session({ source: 'simulated' }));
    expect(html).toContain('Simulated Session (Demo Data)');
    expect(html).toContain(SIMULATED_SESSION_NOTICE);
    expect(html).not.toContain('Rhythm Session Report');
  });

  test('a sensor session report names its source and carries no simulated notice', () => {
    const html = SessionExporter.toHTML(session({ source: 'ble_innovo' }));
    expect(html).toContain('Rhythm Session Report');
    expect(html).toContain('Innovo iP900BP-B');
    expect(html).not.toContain('SIMULATED DATA');
  });

  test('the summary CSV carries the source', () => {
    const lines = SessionExporter.toCSV(session({ source: 'simulated' })).split('\n');
    expect(lines[0].split(',').pop()).toBe('Source');
    expect(lines[1].split(',').pop()).toBe('Simulated rhythm (not a person)');
  });
});

describe('exports name the match score honestly', () => {
  test('raw and beat-log CSVs have no "confidence" column', () => {
    const raw = SessionExporter.toRawCSV(session({ rawBeats: [beat('camera')] })).split('\n')[0];
    expect(raw).toContain('match_share_pct');
    expect(raw).not.toContain('confidence');
    beatLogger.clear();
    const log = beatLogger.toCSV().split('\n')[0];
    expect(log).toContain('dance_match_share_pct');
    expect(log).not.toContain('confidence');
  });
});
