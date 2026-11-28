/**
 * Main monitor screen — the full pipeline running end-to-end.
 *
 * Data flow:
 * 1. Data source (simulated, BLE, or camera) produces PPIs
 * 2. Quality gate filters PPIs
 * 3. Valid PPIs feed into pipeline (dual normalization)
 * 4. Every beat: compute torus point (adaptive for display, fixed for features)
 * 5. Every 10 beats: compute κ median, Gini, spread → match dance
 * 6. Update all display components
 * 7. Session records all data
 */
import React, { useEffect, useRef, useCallback, useState } from 'react';
import {
  View, Text, StyleSheet, ScrollView, useWindowDimensions,
  TouchableOpacity, AppState, Alert,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import Svg, { Polyline } from 'react-native-svg';
import {
  startChestAccel, stopChestAccel, clearAccelBuffer,
  getAccelBuffer, isAccelAvailable, detectMotionArtifact,
} from '../../src/sensors/chest-accel';
import {
  getBreathRate, getLatestIBI, getFilteredZForDisplay,
} from '../../src/sensors/respiratory';
import { useSimulatedPulseOx, SCENARIO_LABELS } from '../../src/hooks/use-simulated-pulse-ox';
import { useCameraPPG } from '../../src/hooks/use-camera-ppg';
import { useInnovoPulseOx } from '../../src/ble/use-innovo-pulse-ox';
import { useMonitorPipeline } from '../../src/hooks/use-monitor-pipeline';
import { useSessionRecorder } from '../../src/hooks/use-session-recorder';
import { useDataSource, baselineNamespaceFor } from '../../src/context/data-source-context';
import { SignalQualityBadge } from '../../src/display/SignalQualityBadge';
import { BPMDisplay } from '../../src/display/BPMDisplay';
import { SpO2Display } from '../../src/display/SpO2Display';
import { TorusDisplay } from '../../src/display/TorusDisplay';
import { DanceCard } from '../../src/display/DanceCard';
import { ThreeQuestions } from '../../src/display/ThreeQuestions';
import { MetricsRow } from '../../src/display/MetricsRow';
import { ComparisonStrip } from '../../src/display/ComparisonStrip';
import { ValidationCard } from '../../src/display/ValidationCard';
import { Onboarding } from '../../src/display/Onboarding';
import { useOnboarding } from '../../src/hooks/use-onboarding';
import { BaselineIndicator } from '../../src/display/BaselineIndicator';
import { SIGNAL_GAP_MS } from '../../shared/constants';
import { debugLog } from '../../shared/debug';
import { AlertService, type AlertEvent } from '../../src/alerts/alert-service';
import { sessionStore } from '../../src/session/session-store-instance';
import { appStorage } from '../../src/session/async-storage-adapter';
import { beatLogger } from '../../src/session/beat-logger';
import type { Session } from '../../src/session/session-types';

// NO top-level camera import. CameraPPGView is loaded via conditional
// require() inside the component, only when sourceType === 'camera'.
// This ensures VisionCamera crashes never affect BLE or simulated modes.

/** Sessions shorter than this are not worth a History row. */
const MIN_SESSION_BEATS = 10;

/**
 * Change banners in simulated mode. The sensor wording ("Your rhythm
 * pattern has shifted... Consider checking with your provider") is
 * nonsense for a generated rhythm, and must never read as a verdict on the
 * user's own heart.
 */
const SIMULATED_ALERT_TEXT = {
  alert: 'Simulated rhythm shifted from its learned baseline. This is a demo of change detection, not your heart.',
  recovery: 'Simulated rhythm returned to its learned baseline.',
} as const;

export default function MonitorScreen() {
  const router = useRouter();
  const { width } = useWindowDimensions();
  const torusSize = Math.min(width - 32, 300);
  const {
    sourceType, simulatedScenario, baselineResetCounter, forceBaselineCounter,
    ppgValidationMode, replayOnboardingCounter, filterSensitivity, devMode,
  } = useDataSource();
  const { seen: onboardingSeen, markSeen: markOnboardingSeen } = useOnboarding();
  const [replayOnboarding, setReplayOnboarding] = useState(false);
  const simulated = useSimulatedPulseOx(simulatedScenario, false); // no auto-start
  const camera = useCameraPPG(filterSensitivity);
  const ble = useInnovoPulseOx(filterSensitivity);

  // Select active source based on sourceType
  const pulseOx = sourceType === 'camera' ? camera
    : sourceType === 'ble_innovo' ? ble
    : simulated;

  // processFrame is a stable callback, so this identity is stable too and the
  // camera's native frame processor is installed once, not once per render.
  const cameraProcessFrame = camera.processFrame;
  const handleCameraFrame = useCallback((redMean: number, timestampMs: number) => {
    cameraProcessFrame(redMean, timestampMs);
  }, [cameraProcessFrame]);

  const {
    state, processPPI, reset, resetBaseline, forceEstablishBaseline, getBaselineService,
    flushBaselineProgress,
  } = useMonitorPipeline(appStorage, baselineNamespaceFor(sourceType));

  // The baseline's true recording time. Passing Date.now() here made the
  // indicator always read "0m ago", even for a baseline restored from storage
  // that was recorded days earlier.
  const baselineRecordedAt = !state.isLearningBaseline
    ? getBaselineService().getBaseline()?.recordedAt ?? null
    : null;
  const {
    recState, startSession, recordBeat, recordChangeEvent, snapshotSession, endSession,
  } = useSessionRecorder();

  // AlertService and its 30-minute suppression were fully implemented and
  // tested but wired to nothing, so the spec's 3-sigma sustained alert never
  // reached the user. It is driven here from the pipeline's change level.
  const alertService = useRef(new AlertService());
  const [activeAlert, setActiveAlert] = useState<AlertEvent | null>(null);
  const prevChangeLevel = useRef(state.changeLevel);
  // The dance seen while the rhythm was still at baseline — the "before" of a
  // change event. Both sides were previously logged as the current dance
  // ("The Mosh Pit to The Mosh Pit").
  const stableDanceRef = useRef<string | null>(null);
  const isLearningRef = useRef(state.isLearningBaseline);
  isLearningRef.current = state.isLearningBaseline;

  const sessionStarted = useRef(false);
  const prevResetCounter = useRef(baselineResetCounter);

  // Stale-signal detection: beats stopped arriving while the source still
  // reports "connected" (finger removed, BLE stall the hook hasn't caught yet)
  const lastBeatAtRef = useRef<number | null>(null);
  const [signalStale, setSignalStale] = useState(false);
  useEffect(() => {
    const id = setInterval(() => {
      const last = lastBeatAtRef.current;
      // Deliberately NOT gated on connectionStatus === 'connected'. Requiring
      // a live connection turned the staleness treatment OFF at the exact
      // moment it mattered most — when reconnect gave up and the status went
      // 'disconnected', the banner vanished and the torus snapped back to full
      // brightness over a minutes-old reading.
      setSignalStale(last !== null && Date.now() - last > SIGNAL_GAP_MS);
    }, 1000);
    return () => clearInterval(id);
  }, []);

  // Chest mode state (Developer mode only — a research control)
  const [chestMode, setChestMode] = useState(false);
  const [showChestOverlay, setShowChestOverlay] = useState(false);
  const [breathRate, setBreathRate] = useState<number | null>(null);
  const [breathWaveform, setBreathWaveform] = useState<{ timestamp: number; value: number }[]>([]);
  const breathUpdateRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const chestOverlayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopChest = useCallback(() => {
    stopChestAccel();
    setChestMode(false);
    setShowChestOverlay(false);
    setBreathRate(null);
    setBreathWaveform([]);
    if (breathUpdateRef.current) {
      clearInterval(breathUpdateRef.current);
      breathUpdateRef.current = null;
    }
    if (chestOverlayTimerRef.current) {
      clearTimeout(chestOverlayTimerRef.current);
      chestOverlayTimerRef.current = null;
    }
  }, []);

  // Chest mode toggle handler
  const toggleChestMode = useCallback(() => {
    if (!chestMode) {
      if (!isAccelAvailable()) {
        Alert.alert('Chest Mode Unavailable', 'The accelerometer is not available on this device.');
        return;
      }
      const started = startChestAccel();
      if (started) {
        setChestMode(true);
        setShowChestOverlay(true);
        // Auto-dismiss overlay after 5 seconds
        chestOverlayTimerRef.current = setTimeout(() => setShowChestOverlay(false), 5000);
        // Update breath rate and waveform every 2 seconds
        breathUpdateRef.current = setInterval(() => {
          const buf = getAccelBuffer();
          setBreathRate(getBreathRate(buf));
          setBreathWaveform(getFilteredZForDisplay(buf, 20000));
        }, 2000);
      }
    } else {
      stopChest();
    }
  }, [chestMode, stopChest]);

  // Cleanup chest mode on unmount, and when Developer mode is switched off
  useEffect(() => {
    if (!devMode && chestMode) stopChest();
  }, [devMode, chestMode, stopChest]);
  useEffect(() => () => stopChest(), [stopChest]);

  // Show the intro on first launch (once storage resolves) or on replay. The
  // source does not connect until the intro is dismissed — otherwise the
  // simulator was already 40 beats into a session behind the slides.
  const showOnboarding = replayOnboarding || onboardingSeen === false;
  const sourceReady = onboardingSeen !== null && !showOnboarding;

  // Changing the simulated rhythm must clear the pipeline too. The simulator
  // restarts in ~50ms — well under SIGNAL_GAP_MS — so the watchdog does not
  // see a gap, and ~60 beats of the previous scenario stayed in the torus and
  // curvature buffers, blending into the new scenario's dance match.
  const prevScenario = useRef(simulatedScenario);
  useEffect(() => {
    if (prevScenario.current === simulatedScenario) return;
    prevScenario.current = simulatedScenario;
    if (sourceType !== 'simulated') return;
    lastBeatAtRef.current = null;
    setSignalStale(false);
    // Keep the rate-vs-geometry history: the strip's whole point is showing
    // "before" and "after" a rhythm change side by side.
    reset({ keepHistory: true });
    beatLogger.clear();
    // A scenario switch is a new experiment: clear the previous banner and
    // the 30-minute suppression so the next alert can actually show — but
    // keep the level history so switching back to the baseline rhythm still
    // produces the "returned to baseline" banner.
    setActiveAlert(null);
    alertService.current.clearSuppression();
    // While the baseline is still LEARNING, every scenario played so far has
    // been feeding it (and that progress is persisted). A rehearsed Mosh Pit
    // made the baseline so wide that the real Mosh Pit never registered as a
    // change. Start learning over on the new rhythm.
    if (isLearningRef.current) void resetBaseline();
  }, [simulatedScenario, sourceType, reset, resetBaseline]);

  // Connect/disconnect all sources when sourceType changes + reset pipeline
  const prevSourceType = useRef(sourceType);
  useEffect(() => {
    debugLog('SOURCE_ACTIVE:', sourceType, 'ready=', sourceReady);

    // Disconnect all sources first
    simulated.disconnect();
    camera.disconnect();
    ble.disconnect();

    // Reset pipeline when source actually changes (not on first mount). The
    // baseline is NOT reset: simulated and sensor baselines live in separate
    // namespaces and the pipeline hook switches between them.
    if (prevSourceType.current !== sourceType) {
      prevSourceType.current = sourceType;
      lastBeatAtRef.current = null;
      setSignalStale(false);
      reset();
      beatLogger.clear();
      clearAccelBuffer();
      setActiveAlert(null);
      alertService.current.reset();
      // End current session so old data doesn't mix
      void flushSession();
    }

    if (!sourceReady) return;

    // Connect the selected source. In PPG validation mode, BLE and camera
    // both run so their rolling BPM can be compared live.
    if (sourceType === 'simulated') {
      simulated.connect();
    }
    if (sourceType === 'camera' || ppgValidationMode) {
      camera.connect('camera');
    }
    if (sourceType === 'ble_innovo' || ppgValidationMode) {
      ble.connect();
    }
  }, [sourceType, ppgValidationMode, sourceReady]); // eslint-disable-line react-hooks/exhaustive-deps

  // Remember the dance the rhythm held while at baseline, for change events.
  useEffect(() => {
    if (state.danceMatch && (state.changeLevel === 'normal' || state.changeLevel === 'learning')) {
      stableDanceRef.current = state.danceMatch.name;
    }
  }, [state.danceMatch, state.changeLevel]);

  // Drive alerts + session change-event log from the pipeline's change level.
  useEffect(() => {
    const level = state.changeLevel;
    const prev = prevChangeLevel.current;
    if (level === prev) return;
    prevChangeLevel.current = level;

    // 'learning' with an established baseline is the geometry warming up
    // after a reset, not a verdict. Feeding it to the alert service made it
    // forget it had alerted, so the recovery banner never showed.
    if (level === 'learning' && !state.isLearningBaseline) return;

    const danceName = state.danceMatch?.name ?? 'Unknown';
    if (level === 'notice' || level === 'alert') {
      recordChangeEvent(
        level, state.changeStatus.mahalanobisDistance,
        stableDanceRef.current ?? danceName, danceName,
      );
    }

    const events = alertService.current.processLevelChange(
      level, state.changeStatus.mahalanobisDistance, danceName,
    );
    for (const ev of events) {
      debugLog('ALERT_EVENT:', ev.type, ev.message);
      setActiveAlert(ev);
      if (ev.type === 'alert') {
        // Three pulses, per SPEC 5.1. Haptics is optional at runtime.
        try {
          const Haptics = require('expo-haptics');
          for (let i = 0; i < 3; i++) {
            setTimeout(
              () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning),
              i * 400,
            );
          }
        } catch {
          // no haptics available — banner alone
        }
      }
    }
  }, [state.changeLevel, state.changeStatus.mahalanobisDistance, state.danceMatch, state.isLearningBaseline, recordChangeEvent]);

  // Watch for baseline reset requests from Settings
  useEffect(() => {
    if (baselineResetCounter > prevResetCounter.current) {
      prevResetCounter.current = baselineResetCounter;
      setActiveAlert(null);
      alertService.current.reset();
      void resetBaseline();
    }
  }, [baselineResetCounter, resetBaseline]);

  // Watch for "replay intro" requests from Settings
  const prevReplayCounter = useRef(replayOnboardingCounter);
  useEffect(() => {
    if (replayOnboardingCounter > prevReplayCounter.current) {
      prevReplayCounter.current = replayOnboardingCounter;
      setReplayOnboarding(true);
    }
  }, [replayOnboardingCounter]);

  // Watch for force-establish baseline requests from Settings (dev/demo).
  // The outcome is reported here, not assumed in Settings: the request used
  // to be answered with a success dialog before anything had happened, while
  // the actual "not enough data" went to the console.
  const prevForceCounter = useRef(forceBaselineCounter);
  useEffect(() => {
    if (forceBaselineCounter > prevForceCounter.current) {
      prevForceCounter.current = forceBaselineCounter;
      const r = forceEstablishBaseline();
      if (r.established) {
        setActiveAlert(null);
        alertService.current.reset();
        Alert.alert(
          'Baseline established',
          `Frozen from ${r.rawBeats} beats (${r.featureSamples} rhythm windows). ` +
          'Change detection is active — switch the scenario on the Settings tab to watch it react.',
        );
      } else {
        Alert.alert(
          'Not enough data yet',
          `${r.rawBeats} of ${r.requiredBeats} beats and ${r.featureSamples} of ${r.requiredSamples} ` +
          'rhythm windows so far. Keep the Monitor running (about 3 minutes at 75 BPM) and try again.',
        );
      }
    }
  }, [forceBaselineCounter, forceEstablishBaseline]);

  // latestBeat carries a sequence counter, so every beat changes identity and
  // triggers this effect — even when two consecutive PPIs are numerically
  // equal. Every source is required to provide it (see PulseOxInterface).
  const latestBeat = pulseOx.latestBeat;

  // Feed PPIs from pulse source into the pipeline
  useEffect(() => {
    const ppi = latestBeat?.ppi;
    if (ppi !== null && ppi !== undefined) {
      const now = Date.now();
      lastBeatAtRef.current = now;
      setSignalStale(false);

      // `snap` is this beat's state. Everything logged below must read from it
      // rather than from `state`, which is still the previous beat's snapshot.
      const snap = processPPI(ppi, now);

      // Auto-start session on first valid PPI
      if (!sessionStarted.current) {
        startSession(sourceType);
        sessionStarted.current = true;
      }

      // Build per-beat raw data for research export
      const rawSource = sourceType === 'ble_innovo' ? 'ble_ppg' as const
        : sourceType === 'camera' ? 'camera' as const
        : 'simulated' as const;
      const rawBeat = {
        timestamp_ms: now,
        ppi_ms: ppi,
        source: rawSource,
        raw_ppg: null as number | null,
        spo2: (sourceType === 'ble_innovo' ? ble.spo2 : null) as number | null,
        device_bpm: (sourceType === 'ble_innovo' ? ble.deviceBPM : null) as number | null,
        baseline_distance: snap.changeStatus.level !== 'learning'
          ? snap.changeStatus.mahalanobisDistance : null,
        trail_length: snap.trailLength,
      };

      // Record beat for session (with raw data)
      recordBeat(snap.danceMatch, rawBeat);

      // Append to CSV beat logger for research export
      const dp = snap.displayPoints;
      const lastPt = dp.length > 0 ? dp[dp.length - 1] : null;
      const accelBuf = chestMode ? getAccelBuffer() : [];
      beatLogger.append({
        timestamp: new Date(now).toISOString(),
        beat_number: snap.totalBeats,
        ppi_ms: ppi,
        source: sourceType,
        spo2: sourceType === 'ble_innovo' ? ble.spo2 : null,
        bpm: snap.bpm,
        pi_percent: sourceType === 'ble_innovo' ? ble.perfusionIndex : null,
        dance_name: snap.danceMatch?.name ?? null,
        dance_match_share_pct: snap.danceMatch ? Math.round(snap.danceMatch.confidence * 100) : null,
        kappa: snap.kappaMedian,
        gini: snap.gini,
        sigma: snap.spread,
        theta1: lastPt?.theta1 ?? 0,
        theta2: lastPt?.theta2 ?? 0,
        trail_length: snap.trailLength,
        motion_artifact: chestMode ? detectMotionArtifact(now, ppi) : false,
        breath_rate: chestMode ? getBreathRate(accelBuf) : null,
        ibi_ms: chestMode ? getLatestIBI(accelBuf) : null,
      });
    }
  }, [latestBeat, pulseOx.latestPPI]); // eslint-disable-line react-hooks/exhaustive-deps

  const persistSession = useCallback(async (session: Session, final: boolean) => {
    if (session.beatCount < MIN_SESSION_BEATS) return;
    try {
      await sessionStore.saveSession(session);
    } catch (e: any) {
      console.warn('SESSION_SAVE_FAILED:', e?.message ?? e);
      if (final) {
        Alert.alert(
          'Could not save session',
          'The app\'s storage is full or unreadable. Delete old sessions from History, then record again.',
        );
      }
    }
  }, []);

  /**
   * Persist the in-progress session, if any. Safe to call repeatedly:
   * endSession() nulls its own state and returns null on a second call.
   */
  const flushSession = useCallback(async () => {
    // Baseline learning accumulates across sessions, so whatever progress this
    // session made has to reach storage before the app goes away.
    void flushBaselineProgress();
    if (!sessionStarted.current) return;
    const session = endSession();
    sessionStarted.current = false;
    if (session) await persistSession(session, true);
  }, [endSession, flushBaselineProgress, persistSession]);

  /**
   * Checkpoint the in-progress session WITHOUT ending it. Leaving the Monitor
   * tab used to leave History empty ("No sessions recorded yet") while the
   * Monitor said "Recording • 400 beats", because nothing was written until
   * the app was backgrounded. The same id is upserted, so the row simply
   * grows while the recording continues.
   */
  const checkpointSession = useCallback(async () => {
    void flushBaselineProgress();
    const snapshot = snapshotSession();
    if (snapshot) await persistSession(snapshot, false);
  }, [snapshotSession, flushBaselineProgress, persistSession]);

  useFocusEffect(useCallback(() => {
    return () => { void checkpointSession(); };
  }, [checkpointSession]));

  // Save on unmount and when the app leaves the foreground. Without this a
  // long recording that never hit a source change or a 5-minute disconnect
  // was simply lost on force-close, despite "Recording • N beats" on screen.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'background' || next === 'inactive') void flushSession();
    });
    return () => {
      sub.remove();
      void flushSession();
    };
  }, [flushSession]);

  // Auto-end session when disconnected
  const disconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (pulseOx.connectionStatus === 'disconnected' && sessionStarted.current) {
      // Auto-end after 5 minutes of disconnection
      disconnectTimer.current = setTimeout(async () => {
        await flushSession();
        // Clear the beat log too: reset() restarts beat_number at 1, so a
        // later export otherwise interleaved two beat-number sequences in one
        // file with no delimiter between them.
        beatLogger.clear();
        reset();
      }, 5 * 60 * 1000);
    } else if (disconnectTimer.current) {
      clearTimeout(disconnectTimer.current);
      disconnectTimer.current = null;
    }
    return () => {
      if (disconnectTimer.current) clearTimeout(disconnectTimer.current);
    };
  }, [pulseOx.connectionStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  const danceName = state.danceMatch?.name ?? null;

  // Convert breath waveform to SVG polyline points string
  const breathWaveformToPoints = (
    data: { timestamp: number; value: number }[],
    w: number,
    h: number,
  ): string => {
    if (data.length < 2) return '';
    const tMin = data[0].timestamp;
    const tMax = data[data.length - 1].timestamp;
    const tRange = tMax - tMin || 1;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (const d of data) {
      if (d.value < vMin) vMin = d.value;
      if (d.value > vMax) vMax = d.value;
    }
    const vRange = vMax - vMin || 1;
    const pad = 2;
    return data.map(d => {
      const x = ((d.timestamp - tMin) / tRange) * w;
      const y = pad + (1 - (d.value - vMin) / vRange) * (h - 2 * pad);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
  };

  // Header connection text. When a sensor source is idle it explains why and
  // offers a retry — the only way to retry used to be switching source.
  const status = pulseOx.connectionStatus;
  const canRetry = status === 'disconnected' && sourceType !== 'simulated' && sourceReady;
  const connectionText = status === 'connected'
    ? pulseOx.sourceName
    : status === 'scanning'
      ? 'Scanning for sensor...'
      : status === 'reconnecting'
        ? 'Reconnecting...'
        : status === 'connecting'
          ? (sourceType === 'camera' ? 'Starting camera...' : 'Connecting...')
          : canRetry
            ? 'Disconnected — tap to try again'
            : 'Disconnected';

  const badgeQuality = status === 'disconnected'
    ? 'disconnected'
    : signalStale ? 'poor' : pulseOx.signalQuality;

  const dimmed = signalStale || status === 'reconnecting';

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
      <Onboarding
        visible={showOnboarding}
        onDone={() => {
          setReplayOnboarding(false);
          markOnboardingSeen();
        }}
      />
      <ScrollView style={styles.container} contentContainerStyle={styles.content}>
        {/* Disclaimer banner */}
        <View style={styles.disclaimer}>
          <Text style={styles.disclaimerText}>
            RESEARCH PROTOTYPE — Not a medical device
          </Text>
        </View>

        {/* Simulated mode must never pass for a measurement of the user. */}
        {sourceType === 'simulated' && (
          <TouchableOpacity
            style={styles.simBanner}
            onPress={() => router.navigate('/settings')}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel="Simulated data, not your pulse. Opens Settings to choose a sensor."
          >
            <Text style={styles.simBannerTitle}>SIMULATED HEART — NOT YOUR PULSE</Text>
            <Text style={styles.simBannerText}>
              Everything on this screen comes from the app's built-in
              {' '}{SCENARIO_LABELS[simulatedScenario] ?? simulatedScenario} rhythm generator.
              Tap to choose the Innovo oximeter or the camera in Settings.
            </Text>
          </TouchableOpacity>
        )}

        {/* Header: connection + signal quality */}
        <View style={styles.header}>
          <TouchableOpacity
            disabled={!canRetry}
            onPress={() => pulseOx.connect()}
            hitSlop={{ top: 12, bottom: 12, left: 8, right: 8 }}
            style={styles.connectionTouch}
          >
            <Text style={[styles.connectionText, canRetry && styles.connectionRetry]} numberOfLines={1}>
              {connectionText}
            </Text>
          </TouchableOpacity>
          <View style={styles.headerRight}>
            {devMode && (
              <TouchableOpacity
                style={[styles.chestToggle, chestMode && styles.chestToggleActive]}
                onPress={toggleChestMode}
                hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
              >
                <Text style={[styles.chestToggleText, chestMode && styles.chestToggleTextActive]}>
                  Chest
                </Text>
              </TouchableOpacity>
            )}
            <SignalQualityBadge quality={badgeQuality} />
          </View>
        </View>

        {/* Why the sensor is idle, in plain words */}
        {status === 'disconnected' && pulseOx.statusMessage && (
          <TouchableOpacity style={styles.statusBanner} onPress={() => pulseOx.connect()} activeOpacity={0.85}>
            <Text style={styles.statusBannerText}>{pulseOx.statusMessage}</Text>
          </TouchableOpacity>
        )}

        {/* Change alert banner — dismissible, never diagnostic */}
        {activeAlert && (
          <TouchableOpacity
            style={[
              styles.alertBanner,
              activeAlert.type === 'recovery' && styles.alertBannerRecovery,
            ]}
            onPress={() => setActiveAlert(null)}
            activeOpacity={0.85}
          >
            <Text style={styles.alertBannerText}>
              {sourceType === 'simulated' ? SIMULATED_ALERT_TEXT[activeAlert.type] : activeAlert.message}
            </Text>
            <Text style={styles.alertBannerDismiss}>Tap to dismiss</Text>
          </TouchableOpacity>
        )}

        {/* Signal continuity banner — stale data must never look live */}
        {(signalStale || status === 'reconnecting') && (
          <View style={styles.signalBanner}>
            <Text style={styles.signalBannerText}>
              {status === 'reconnecting'
                ? 'Sensor connection lost — reconnecting...'
                : status === 'disconnected'
                  ? 'Sensor disconnected — reading below is not live'
                  : 'Signal lost — check sensor contact'}
            </Text>
          </View>
        )}

        {/* Chest mode instruction overlay */}
        {showChestOverlay && (
          <TouchableOpacity
            style={styles.chestOverlay}
            onPress={() => setShowChestOverlay(false)}
            activeOpacity={0.9}
          >
            <Text style={styles.chestOverlayText}>
              Place phone flat on chest.{'\n'}Look forward, breathe naturally.
            </Text>
            <Text style={styles.chestOverlayDismiss}>Tap to dismiss</Text>
          </TouchableOpacity>
        )}

        {/* Camera PPG view — loaded via conditional require() so
             VisionCamera is never evaluated unless camera mode is active.
             CameraPPGView itself wraps CameraPPGNative in a try-catch,
             so even if VisionCamera crashes on require(), we get a
             graceful fallback instead of a dead monitor screen. */}
        {(sourceType === 'camera' || ppgValidationMode) && sourceReady && (() => {
          try {
            const CameraView = require('../../src/display/CameraPPGView').default;
            return (
              <CameraView
                onFrame={handleCameraFrame}
                active={camera.connectionStatus === 'connected' || camera.connectionStatus === 'connecting'}
                ppgState={camera.ppgState}
                peakCount={camera.peakCount}
              />
            );
          } catch (e: any) {
            console.warn('CAMERA_REQUIRE_FAILED:', e?.message);
            return (
              <View style={styles.cameraFallback}>
                <Text style={styles.cameraFallbackText}>
                  Camera unavailable
                </Text>
              </View>
            );
          }
        })()}

        {/* PPG validation readout (dev): BLE vs camera rolling BPM */}
        {ppgValidationMode && (
          <ValidationCard
            blePPI={ble.latestPPI}
            bleConnected={ble.connectionStatus === 'connected'}
            cameraPPI={camera.latestPPI}
            cameraConnected={camera.connectionStatus === 'connected'}
          />
        )}

        {/* BPM display */}
        <BPMDisplay bpm={state.bpm} bpm15={state.bpm15} sourceName={pulseOx.sourceName} />

        {/* SpO2 display (Innovo BLE source — free data from status packets) */}
        {sourceType === 'ble_innovo' && ble.spo2 !== null && (
          <SpO2Display spo2={ble.spo2} perfusionIndex={ble.perfusionIndex ?? undefined} />
        )}

        {/* Dance card */}
        <DanceCard match={state.danceMatch} />

        {/* Torus display — dimmed while the signal is stale so the last
             reading is visibly not live */}
        <View style={{ opacity: dimmed ? 0.35 : 1 }}>
          <TorusDisplay
            points={state.displayPoints}
            danceName={danceName}
            size={torusSize}
            trailLength={state.trailLength}
          />
        </View>

        {/* Rate vs geometry comparison — the "same BPM, different dance" story */}
        {(state.isDancing || state.featureHistory.length >= 2) && (
          <ComparisonStrip history={state.featureHistory} width={torusSize} />
        )}

        {/* Breath rate display + waveform (chest mode only) */}
        {chestMode && (
          <View style={styles.breathSection}>
            <Text style={styles.breathRateText}>
              BR: {breathRate !== null ? `${breathRate} /min` : '--'}
            </Text>
            {breathWaveform.length > 2 && (
              <View style={styles.breathWaveContainer}>
                <Svg width={torusSize} height={40}>
                  <Polyline
                    points={breathWaveformToPoints(breathWaveform, torusSize, 40)}
                    fill="none"
                    stroke="rgba(96,165,250,0.3)"
                    strokeWidth="1.5"
                  />
                </Svg>
              </View>
            )}
          </View>
        )}

        {/* Baseline indicator */}
        <BaselineIndicator
          isLearning={state.isLearningBaseline}
          progress={state.baselineLearningProgress}
          sampleCount={state.baselineBeatCount}
          observedMs={state.baselineObservedMs}
          baselineRecordedAt={baselineRecordedAt}
          baselineBeatCount={!state.isLearningBaseline ? state.baselineBeatCount : null}
        />

        {/* Three questions */}
        <ThreeQuestions
          isDancing={state.isDancing}
          currentDance={state.danceMatch}
          changeLevel={state.changeLevel}
          isLearningBaseline={state.isLearningBaseline}
        />

        {/* Metrics row */}
        <MetricsRow
          bpm={state.bpm ?? 0}
          kappa={state.kappaMedian}
          gini={state.gini}
          distance={state.changeStatus.level !== 'learning' ? state.changeStatus.mahalanobisDistance : null}
        />

        {/* Session info */}
        {recState.isRecording && (
          <View style={styles.sessionInfo}>
            <Text style={styles.sessionText}>
              Recording • {recState.beatCount} beats •{' '}
              {Math.floor(recState.elapsedMs / 1000)}s
            </Text>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#05050a',
  },
  container: {
    flex: 1,
  },
  content: {
    padding: 16,
    paddingBottom: 32,
  },
  disclaimer: {
    backgroundColor: '#1a1a2e',
    borderRadius: 6,
    padding: 8,
    marginBottom: 12,
    alignItems: 'center',
  },
  simBanner: {
    backgroundColor: '#2e1065',
    borderColor: '#a855f7',
    borderWidth: 2,
    borderRadius: 8,
    padding: 12,
    marginBottom: 12,
  },
  simBannerTitle: {
    color: '#f5f3ff',
    fontSize: 15,
    fontWeight: '800',
    letterSpacing: 0.5,
    textAlign: 'center',
  },
  simBannerText: {
    color: '#ddd6fe',
    fontSize: 12,
    lineHeight: 17,
    marginTop: 4,
    textAlign: 'center',
  },
  disclaimerText: {
    color: '#f59e0b',
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.5,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
    gap: 8,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  connectionTouch: {
    flexShrink: 1,
    minHeight: 32,
    justifyContent: 'center',
  },
  connectionText: {
    color: '#64748b',
    fontSize: 12,
  },
  connectionRetry: {
    color: '#60a5fa',
    textDecorationLine: 'underline',
  },
  statusBanner: {
    backgroundColor: '#12203a',
    borderLeftWidth: 3,
    borderLeftColor: '#60a5fa',
    borderRadius: 6,
    padding: 10,
    marginBottom: 12,
  },
  statusBannerText: {
    color: '#cbd5e1',
    fontSize: 13,
    lineHeight: 18,
  },
  signalBanner: {
    backgroundColor: '#2d1a1a',
    borderRadius: 6,
    padding: 8,
    marginBottom: 12,
    alignItems: 'center',
  },
  signalBannerText: {
    color: '#f87171',
    fontSize: 12,
    fontWeight: '600',
  },
  alertBanner: {
    backgroundColor: '#3b1d1d',
    borderLeftWidth: 3,
    borderLeftColor: '#f59e0b',
    borderRadius: 6,
    padding: 10,
    marginBottom: 12,
  },
  alertBannerRecovery: {
    backgroundColor: '#14281f',
    borderLeftColor: '#34d399',
  },
  alertBannerText: {
    color: '#e2e8f0',
    fontSize: 13,
    fontWeight: '600',
  },
  alertBannerDismiss: {
    color: '#64748b',
    fontSize: 11,
    marginTop: 4,
  },
  chestToggle: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#334155',
  },
  chestToggleActive: {
    backgroundColor: '#1e3a5f',
    borderColor: '#60a5fa',
  },
  chestToggleText: {
    color: '#64748b',
    fontSize: 11,
    fontWeight: '600',
  },
  chestToggleTextActive: {
    color: '#60a5fa',
  },
  chestOverlay: {
    backgroundColor: 'rgba(0,0,0,0.85)',
    borderRadius: 12,
    padding: 24,
    marginBottom: 12,
    alignItems: 'center',
  },
  chestOverlayText: {
    color: '#e2e8f0',
    fontSize: 16,
    textAlign: 'center',
    lineHeight: 24,
  },
  chestOverlayDismiss: {
    color: '#64748b',
    fontSize: 12,
    marginTop: 12,
  },
  cameraFallback: {
    height: 120,
    borderRadius: 12,
    backgroundColor: '#0a0a1a',
    marginBottom: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  cameraFallbackText: {
    color: '#94a3b8',
    fontSize: 14,
  },
  breathSection: {
    alignItems: 'center',
    marginBottom: 8,
  },
  breathRateText: {
    color: '#60a5fa',
    fontSize: 14,
    fontFamily: 'monospace',
    marginBottom: 4,
  },
  breathWaveContainer: {
    alignItems: 'center',
  },
  sessionInfo: {
    alignItems: 'center',
    paddingVertical: 8,
  },
  sessionText: {
    color: '#64748b',
    fontSize: 12,
    fontFamily: 'monospace',
  },
});
