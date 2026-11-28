/**
 * Data source context — which source feeds the monitor (simulated, Innovo
 * BLE oximeter, or camera PPG), the simulated scenario, and the handful of
 * cross-tab requests Settings sends to the Monitor screen.
 *
 * The chosen source and scenario persist across launches (see
 * source-preference.ts). Children render only once the saved choice is
 * known, so the Monitor never starts the simulator for a user who picked a
 * sensor, and never mistakes the restore for a source switch.
 */
import React, {
  createContext, useContext, useState, useMemo, useEffect, useRef, useCallback,
  type ReactNode,
} from 'react';
import { View } from 'react-native';
import type { RhythmScenario } from '../../shared/simulator';
import { PPI_DEVIATION_MAX } from '../../shared/constants';
import { appStorage } from '../session/async-storage-adapter';
import type { StorageAdapter } from '../session/session-store';
import {
  DEFAULT_SOURCE_PREFERENCE, loadSourcePreference, saveSourcePreference,
  type DataSourceType, type SourcePreference,
} from './source-preference';

/**
 * 'ble' (a generic Heart Rate Service strap) was offered in Settings but
 * routed to the Innovo-only hook, so it scanned for 30 s and silently gave
 * up. Only sources that actually work are listed.
 */
export type { DataSourceType };

/** Longest the app waits for the saved source before using the default. */
const PREFERENCE_LOAD_TIMEOUT_MS = 1500;

/** Baseline namespace for a source: simulated rhythms vs. a real person. */
export function baselineNamespaceFor(source: DataSourceType): 'simulated' | 'sensor' {
  return source === 'simulated' ? 'simulated' : 'sensor';
}

interface DataSourceContextValue {
  sourceType: DataSourceType;
  setSourceType: (t: DataSourceType) => void;
  simulatedScenario: RhythmScenario;
  setSimulatedScenario: (s: RhythmScenario) => void;
  /**
   * Deviation tolerance for the signal-quality badge: the fraction a beat may
   * differ from the running median before counting as unclean. Higher = more
   * permissive. Never affects which beats are analysed.
   */
  filterSensitivity: number;
  setFilterSensitivity: (v: number) => void;
  /** Incremented when user requests baseline reset from Settings */
  baselineResetCounter: number;
  requestBaselineReset: () => void;
  /** Incremented when user requests force-establish baseline (dev/demo) */
  forceBaselineCounter: number;
  requestForceBaseline: () => void;
  /** Dev: run BLE + camera simultaneously to compare PPG accuracy */
  ppgValidationMode: boolean;
  setPPGValidationMode: (on: boolean) => void;
  /** Incremented when user asks to replay the intro from Settings */
  replayOnboardingCounter: number;
  requestReplayOnboarding: () => void;
  /** Developer section revealed (long-press About); gates research controls. */
  devMode: boolean;
  setDevMode: (on: boolean) => void;
}

const DataSourceContext = createContext<DataSourceContextValue>({
  sourceType: 'simulated',
  setSourceType: () => {},
  simulatedScenario: 'nsr',
  setSimulatedScenario: () => {},
  filterSensitivity: PPI_DEVIATION_MAX,
  setFilterSensitivity: () => {},
  baselineResetCounter: 0,
  requestBaselineReset: () => {},
  forceBaselineCounter: 0,
  requestForceBaseline: () => {},
  ppgValidationMode: false,
  setPPGValidationMode: () => {},
  replayOnboardingCounter: 0,
  requestReplayOnboarding: () => {},
  devMode: false,
  setDevMode: () => {},
});

export function DataSourceProvider({
  children,
  storage = appStorage,
}: {
  children: ReactNode;
  storage?: StorageAdapter;
}) {
  const [loaded, setLoaded] = useState(false);
  const [sourceType, setSourceTypeState] = useState<DataSourceType>(
    DEFAULT_SOURCE_PREFERENCE.sourceType,
  );
  const [simulatedScenario, setSimulatedScenarioState] = useState<RhythmScenario>(
    DEFAULT_SOURCE_PREFERENCE.simulatedScenario,
  );
  // Latest choice, so each setter can save both fields.
  const prefRef = useRef<SourcePreference>({ ...DEFAULT_SOURCE_PREFERENCE });

  useEffect(() => {
    let settled = false;
    const finish = (pref?: SourcePreference) => {
      if (settled) return;
      settled = true;
      if (pref) {
        prefRef.current = pref;
        setSourceTypeState(pref.sourceType);
        setSimulatedScenarioState(pref.simulatedScenario);
      }
      setLoaded(true);
    };
    // Storage that never answers must not leave the app on a blank screen.
    // A late answer is then ignored rather than applied mid-session.
    const timer = setTimeout(() => finish(), PREFERENCE_LOAD_TIMEOUT_MS);
    loadSourcePreference(storage).then(pref => finish(pref));
    return () => {
      settled = true;
      clearTimeout(timer);
    };
  }, [storage]);

  // Saved only when the user actually chooses — never on load, so a slow
  // storage read cannot overwrite their saved choice with the default.
  const setSourceType = useCallback((t: DataSourceType) => {
    prefRef.current = { ...prefRef.current, sourceType: t };
    setSourceTypeState(t);
    void saveSourcePreference(storage, prefRef.current);
  }, [storage]);
  const setSimulatedScenario = useCallback((s: RhythmScenario) => {
    prefRef.current = { ...prefRef.current, simulatedScenario: s };
    setSimulatedScenarioState(s);
    void saveSourcePreference(storage, prefRef.current);
  }, [storage]);
  // Deviation tolerance for the signal-quality badge (see QualityGate).
  // Defaults to the calibrated PPI_DEVIATION_MAX rather than 0, which would
  // have flagged every beat as unclean the moment the control was wired up.
  const [filterSensitivity, setFilterSensitivity] = useState(PPI_DEVIATION_MAX);
  const [baselineResetCounter, setBaselineResetCounter] = useState(0);
  const [forceBaselineCounter, setForceBaselineCounter] = useState(0);
  const [ppgValidationMode, setPPGValidationMode] = useState(false);
  const [replayOnboardingCounter, setReplayOnboardingCounter] = useState(0);
  const [devMode, setDevMode] = useState(false);

  // Memoize: a fresh object literal here re-rendered every consumer on any
  // state change, including the monitor screen (which already re-renders per
  // beat) on unrelated settings edits.
  const value = useMemo(() => ({
    sourceType,
    setSourceType,
    simulatedScenario,
    setSimulatedScenario,
    filterSensitivity,
    setFilterSensitivity,
    baselineResetCounter,
    requestBaselineReset: () => setBaselineResetCounter(c => c + 1),
    forceBaselineCounter,
    requestForceBaseline: () => setForceBaselineCounter(c => c + 1),
    ppgValidationMode,
    setPPGValidationMode,
    replayOnboardingCounter,
    requestReplayOnboarding: () => setReplayOnboardingCounter(c => c + 1),
    devMode,
    setDevMode,
  }), [
    sourceType, setSourceType, simulatedScenario, setSimulatedScenario,
    filterSensitivity, baselineResetCounter,
    forceBaselineCounter, ppgValidationMode, replayOnboardingCounter, devMode,
  ]);

  if (!loaded) {
    // A few ms at launch while the saved source is read.
    return <View style={{ flex: 1, backgroundColor: '#05050a' }} />;
  }

  return (
    <DataSourceContext.Provider value={value}>
      {children}
    </DataSourceContext.Provider>
  );
}

export function useDataSource() {
  return useContext(DataSourceContext);
}
