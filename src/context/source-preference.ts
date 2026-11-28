/**
 * The user's chosen data source, persisted across launches.
 *
 * The source used to live only in React state and started as 'simulated' on
 * every launch, so someone who had picked their Innovo or the camera was put
 * back on a generated rhythm — a convincing fake heartbeat — each time the
 * app opened. A first launch still defaults to simulated (no sensor is known
 * yet); after that, whatever the user last chose is restored.
 */
import { RHYTHM_SCENARIOS, type RhythmScenario } from '../../shared/simulator';
import type { StorageAdapter } from '../session/session-store';

export const DATA_SOURCE_TYPES = ['simulated', 'ble_innovo', 'camera'] as const;
export type DataSourceType = typeof DATA_SOURCE_TYPES[number];

export const SOURCE_PREFERENCE_KEY = 'data_source_v1';

export interface SourcePreference {
  sourceType: DataSourceType;
  simulatedScenario: RhythmScenario;
}

export const DEFAULT_SOURCE_PREFERENCE: SourcePreference = {
  sourceType: 'simulated',
  simulatedScenario: 'nsr',
};

function isSourceType(v: unknown): v is DataSourceType {
  return typeof v === 'string' && (DATA_SOURCE_TYPES as readonly string[]).includes(v);
}

function isScenario(v: unknown): v is RhythmScenario {
  return typeof v === 'string' && (RHYTHM_SCENARIOS as readonly string[]).includes(v);
}

/**
 * Read the saved preference. Anything missing, unreadable or unknown falls
 * back to the default field by field — never throws.
 */
export async function loadSourcePreference(storage: StorageAdapter): Promise<SourcePreference> {
  let raw: string | null = null;
  try {
    raw = await storage.getItem(SOURCE_PREFERENCE_KEY);
  } catch {
    return { ...DEFAULT_SOURCE_PREFERENCE };
  }
  if (!raw) return { ...DEFAULT_SOURCE_PREFERENCE };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_SOURCE_PREFERENCE };
  }
  const p = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>;
  return {
    sourceType: isSourceType(p.sourceType) ? p.sourceType : DEFAULT_SOURCE_PREFERENCE.sourceType,
    simulatedScenario: isScenario(p.simulatedScenario)
      ? p.simulatedScenario
      : DEFAULT_SOURCE_PREFERENCE.simulatedScenario,
  };
}

/** Save the preference. Failures are logged, not thrown: it is a convenience. */
export async function saveSourcePreference(
  storage: StorageAdapter,
  pref: SourcePreference,
): Promise<void> {
  try {
    await storage.setItem(SOURCE_PREFERENCE_KEY, JSON.stringify(pref));
  } catch (e: any) {
    console.warn('SOURCE_PREFERENCE_WRITE_FAILED:', e?.message ?? e);
  }
}
