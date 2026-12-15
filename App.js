/**
 * GM Counting System — App.js
 * Visual design matches the NUCLEONIX GCS602T physical instrument.
 *
 * ACQ Modes  : PRESET_TIME (default) | CPS | CPM
 * PROG Cycle : OFF → ACQ_SELECT → TIME_ADJUST → READINGS_ADJUST
 *            → [ITERATION_ADJUST → DHV_ADJUST for PRESET_TIME only]
 *            → SAVE_CONFIRM → DATA_STORE → DATA_OUTPUT → DATA_RECALL → DATA_ERASE → OFF
 * HV Control : Arrow buttons at bottom of main panel (30 V or 50 V steps)
 * Global HV  : React Context (GMContext)
 */

import React, {
  useState,
  useEffect,
  useRef,
  useContext,
  createContext,
} from 'react';
import {
  View,
  Text,
  Image,
  TextInput,
  Modal,
  TouchableOpacity,
  StyleSheet,
  Alert,
  Platform,
  StatusBar,
  SafeAreaView,
  ScrollView,
  LogBox,
} from 'react-native';
import * as SQLite from 'expo-sqlite';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import XLSX from 'xlsx';
import { useBleDetector } from './hooks/useBleDetector';
import { authenticateDevice } from './services/deviceAuthService';
import UnauthorizedScreen from './components/UnauthorizedScreen';

// Suppress known React Native internal touch-tracking warning (harmless,
// fires when a drag gesture exits the screen bounds).
LogBox.ignoreLogs(['Cannot record touch move without a touch start']);

// ─── Constants ───────────────────────────────────────────────────────────────
const DATABASE_NAME = 'NP.db';
const HV_MIN = 0;
const MAX_HV = 1250;
const HV_MAX = MAX_HV;
const DEFAULT_HV = 400;
const DEFAULT_PR_TIME = 10;
const COUNT_RATE = 127;

const ACQ_LABELS = {
  PRESET_TIME: 'PRESET TIME',
  CPS: 'CPS',
  CPM: 'CPM',
};

const ACQ_MODE_ORDER = ['PRESET_TIME', 'CPS', 'CPM'];

const PROG_OFF = 'OFF';
const PROG_ACQ_SELECT = 'ACQ_SELECT';
const PROG_TIME_ADJUST = 'TIME_ADJUST';
const PROG_READINGS_ADJUST = 'READINGS_ADJUST';
const PROG_ITERATION_ADJUST = 'ITERATION_ADJUST';
const PROG_DHV_ADJUST = 'DHV_ADJUST';
const PROG_SAVE_CONFIRM = 'SAVE_CONFIRM';
const PROG_SHOW_OK = 'SHOW_OK';

const PROG_DATA_STORE = 'DATA_STORE';
const PROG_DATA_OUTPUT = 'DATA_OUTPUT';
const PROG_DATA_RECALL = 'DATA_RECALL';
const PROG_DATA_ERASE = 'DATA_ERASE';
const PROG_SET_HV = 'SET_HV';        // set base HV before saving

const PROG_DATA_SUBS = [PROG_DATA_STORE, PROG_DATA_OUTPUT, PROG_DATA_RECALL, PROG_DATA_ERASE];

const BOOT_GEIGER = 'BOOT_GEIGER';
const BOOT_NUCLEONIX = 'BOOT_NUCLEONIX';
const BOOT_READY = 'BOOT_READY';

const STORE_MODE_AUTO = 'AUTO';
const STORE_MODE_MANUAL = 'MANUAL';
const OUTPUT_ROUTE_USB = 'USB_PC';
const OUTPUT_ROUTE_PRINTER = 'PRINTER_D25';
const OUTPUT_ROUTE_LABELS = {
  [OUTPUT_ROUTE_USB]: 'USB SERIAL → PC',
  [OUTPUT_ROUTE_PRINTER]: '25-PIN D → PRINTER',
};

const PARAM_FIELD_TIMER = 'TIMER';
const PARAM_FIELD_READINGS = 'READINGS';
const PARAM_FIELD_ITERATIONS = 'ITERATIONS';
const PARAM_FIELD_DHV = 'DHV';

const numToDigits = (n) => {
  const s = String(Math.max(0, Math.min(9999, n))).padStart(4, '0');
  return s.split('').map(Number);
};
const digitsToNum = (d) => Math.max(1, d[0] * 1000 + d[1] * 100 + d[2] * 10 + d[3]);

// ─── Global GM Context ───────────────────────────────────────────────────────
export const GMContext = createContext(null);

function GMProvider({ children }) {
  const [hv, setHv] = useState(DEFAULT_HV);
  const [screen, setScreen] = useState('connect');

  const countCallbackRef = useRef(null);

  const ble = useBleDetector({
    onCountReceived: (count) => {
      countCallbackRef.current?.(count);
    },
  });

  useEffect(() => {
    if (ble.isConnected) setScreen('main');
  }, [ble.isConnected]);

  return (
    <GMContext.Provider value={{ hv, setHv, ble, screen, setScreen, countCallbackRef }}>
      {children}
    </GMContext.Provider>
  );
}

export default function App() {
  const [isAuthenticated, setIsAuthenticated] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [deviceId, setDeviceId] = useState(null);
  const [authError, setAuthError] = useState(null);

  useEffect(() => {
    const checkAuth = async () => {
      try {
        const { authorized, deviceId: id, error } = await authenticateDevice();
        setIsAuthenticated(authorized);
        setDeviceId(id);
        setAuthError(error);
      } catch (error) {
        console.error('Authentication error:', error);
        setIsAuthenticated(false);
        setAuthError(error.message);
      } finally {
        setIsLoading(false);
      }
    };

    checkAuth();
  }, []);

  if (isLoading) {
    return (
      <View style={{ flex: 1, backgroundColor: '#1a1a2e', justifyContent: 'center', alignItems: 'center' }}>
        <StatusBar barStyle="light-content" backgroundColor="#1a1a2e" />
        <Text style={{ color: '#ffffff', fontSize: 18 }}>Verifying device...</Text>
      </View>
    );
  }

  if (!isAuthenticated) {
    return <UnauthorizedScreen deviceId={deviceId} error={authError} />;
  }

  return (
    <GMProvider>
      <GMCountingScreen />
    </GMProvider>
  );
}

// ─── Main Screen ─────────────────────────────────────────────────────────────
function GMCountingScreen() {
  const { hv, setHv } = useContext(GMContext);
  const [hvStep, setHvStep] = useState(30);
  const refHvRef = useRef(0);          // kept for backward compat (sim mode, stored as setHv)
  const hvHistoryRef = useRef([]);      // rolling buffer of last 4 BLE HV readings

  // Simulation fallback: jitter refHv when not BLE-connected
  useEffect(() => {
    const iv = setInterval(() => {
      refHvRef.current = Math.max(0, hv + Math.floor((Math.random() - 0.5) * 6));
    }, 1000);
    return () => clearInterval(iv);
  }, [hv]);


  const [bootStage, setBootStage] = useState(BOOT_GEIGER);
  const [storeDataMode, setStoreDataMode] = useState(STORE_MODE_AUTO);
  const [outputRoute, setOutputRoute] = useState(OUTPUT_ROUTE_USB);
  const [storedReadings, setStoredReadings] = useState([]);
  const [recallIndex, setRecallIndex] = useState(-1);
  const [recallIterIndex, setRecallIterIndex] = useState(0);
  const [pendingMeasurement, setPendingMeasurement] = useState(null);
  const [flashMessage, setFlashMessage] = useState('');
  const [isBleMenuOpen, setIsBleMenuOpen] = useState(false);

  // ── Export rename modal & RECALL state ────────────────────────────────────
  const [exportModalVisible, setExportModalVisible] = useState(false);
  const [exportFileName, setExportFileName] = useState('');
  const exportPendingRef = useRef(null);  // holds the pre-built b64 + rows until user confirms name

  // ── RECALL search & fixed-table state ─────────────────────────────────────
  const [recallSearchModalVisible, setRecallSearchModalVisible] = useState(false);
  const [recallSearchInput, setRecallSearchInput] = useState('');
  const [recallTableModalVisible, setRecallTableModalVisible] = useState(false);
  const [recallTableData, setRecallTableData] = useState([]);
  const [recallTableFileName, setRecallTableFileName] = useState('');
  const [fileNotFoundModalVisible, setFileNotFoundModalVisible] = useState(false);
  const [fileNotFoundName, setFileNotFoundName] = useState('');


  const nextSerialNoRef = useRef(1);
  // Set-local serial number: resets to 0 when user starts a new measurement set.
  // increments by 1 on each START press within the current set.
  const setSnRef = useRef(0);
  const [setSerialNo, setSetSerialNo] = useState(0);
  const dbRef = useRef(null);
  const flashTimeoutRef = useRef(null);
  const rearPanelConfigRef = useRef({
    detectorInput: 'MHV SOCKET',
    powerInput: '+12V ADAPTOR',
    printerPort: '25-PIN D CONNECTOR',
    powerConnected: true,
    detectorConnected: true,
  });

  const [acqMode, setAcqMode] = useState('PRESET_TIME');
  const [draftAcqMode, setDraftAcqMode] = useState('PRESET_TIME');
  const [progSub, setProgSub] = useState(PROG_OFF);
  const [cursorPos, setCursorPos] = useState(0);
  const [draftDigits, setDraftDigits] = useState([0, 0, 1, 0]);
  const [hvCursorPos, setHvCursorPos] = useState(0);
  const [draftHvDigits, setDraftHvDigits] = useState([0, 4, 0, 0]);
  const okTimeoutRef = useRef(null);

  const DEFAULT_ITERATIONS = 1;
  const [iterations, setIterations] = useState(DEFAULT_ITERATIONS);
  const [draftIterations, setDraftIterations] = useState(DEFAULT_ITERATIONS);
  const [dHv, setDHv] = useState(0);
  const [draftDHv, setDraftDHv] = useState(0);
  const [activeParamField, setActiveParamField] = useState(PARAM_FIELD_TIMER);

  const [currentIteration, setCurrentIteration] = useState(0);
  const iterationResultsRef = useRef([]);
  const programSessionRef = useRef(null);

  const [counts, setCounts] = useState(0);
  const [displayedCounts, setDisplayedCounts] = useState(0);
  // Frozen final results shown after execution ends
  const [finalResult, setFinalResult] = useState(null);  // null = no run yet
  // Snapshot shown during the 3-second gap between iterations
  const [iterGapSnapshot, setIterGapSnapshot] = useState(null); // { count } | null
  const [presetTime, setPresetTime] = useState(DEFAULT_PR_TIME);
  const [isRunning, setIsRunning] = useState(false);
  const [elapsedTime, setElapsedTime] = useState(0);
  const [runningTotal, setRunningTotal] = useState(0);  // cumulative PRESET_TIME sum across all iterations
  const [iterationRestartToken, setIterationRestartToken] = useState(0);
  const [blinkOn, setBlinkOn] = useState(true);  // blinking 'A' during counting
  const blinkTimerRef = useRef(null);

  const intervalRef = useRef(null);
  const windowCountsRef = useRef(0);
  const windowElapsedRef = useRef(0);
  const cpmHistoryRef = useRef([]);
  const displayedCountsRef = useRef(0);
  const elapsedTimeRef = useRef(0);
  const countsRef = useRef(0);
  const bleIsConnectedRef = useRef(false);
  const isRunningRef = useRef(false);
  const acqModeRef = useRef('PRESET_TIME');  // tracks acqMode for use inside BLE callback
  const bleCpsRef = useRef(0);              // latest raw CPS from BLE (separate from CPM result)

  const { countCallbackRef, ble } = useContext(GMContext);

  const lastKnownCpsRef = useRef(0);
  const rawBleCpsRef = useRef(0);      // raw per-second count from BLE (never overwritten by CPM calc)
  // preloadActiveRef removed — preload SRTC is no longer sent; HV warming
  // only sends STHV and the device stays quiet until startCollecting() / SRTC.

  useEffect(() => { bleIsConnectedRef.current = ble.isConnected; }, [ble.isConnected]);
  useEffect(() => { isRunningRef.current = isRunning; }, [isRunning]);
  useEffect(() => { acqModeRef.current = acqMode; }, [acqMode]);

  // ── Display queue → live display & BLE timing (1 frame per second) ──────
  // We listen to ble.liveCountToken which is guaranteed to increment on every
  // frame popped from the display queue in useBleDetector (1 frame/sec).
  // In BLE mode, all time progression, display counts, database entries, and
  // end-of-run iterations are driven by this steady 1-second cadence.
  useEffect(() => {
    if (!ble.isConnected || !isRunningRef.current) return;
    if (ble.liveCount == null) return;

    // Always update the raw per-second ref (used by CPS/CPM history)
    rawBleCpsRef.current = ble.liveCount;

    // Advance elapsed time for each popped frame
    elapsedTimeRef.current += 1;
    const nextTime = elapsedTimeRef.current;
    setElapsedTime(nextTime);

    if (acqModeRef.current === 'PRESET_TIME') {
      // PRESET_TIME: smoothly accumulate each drained frame count for display and countsRef
      countsRef.current += ble.liveCount;
      displayedCountsRef.current = countsRef.current;
      setDisplayedCounts(countsRef.current);
      setCounts(countsRef.current);

      if (nextTime >= presetTime) {
        if (intervalRef.current) clearInterval(intervalRef.current);
        
        ble.sendCommand('STPC!').then((ok) => {
          if (!ok) console.warn('[BLE] STPC command failed');
          else console.log('[BLE] STPC sent on iteration completion');
        });

        // Finalize immediately since countsRef.current is already fully accumulated
        finalizeIteration(countsRef.current);
      }
    } else if (acqModeRef.current === 'CPS') {
      // CPS: show the raw per-second value directly
      displayedCountsRef.current = ble.liveCount;
      setDisplayedCounts(ble.liveCount);
      setCounts(ble.liveCount);

      // Record CPS reading
      iterationResultsRef.current.push({
        timeUnit: nextTime,
        count: ble.liveCount,
        setHv: hv   // store the programmed HV, not the measured average
      });
    } else if (acqModeRef.current === 'CPM') {
      // CPM: push raw CPS to history
      cpmHistoryRef.current.push(ble.liveCount);

      // Compute CPM every 5 seconds
      if (cpmHistoryRef.current.length % 5 === 0) {
        const last5 = cpmHistoryRef.current.slice(-5);
        const avg = last5.reduce((a, b) => a + b, 0) / last5.length;
        const cpm = Math.round(avg * 60);
        displayedCountsRef.current = cpm;
        setDisplayedCounts(cpm);
        iterationResultsRef.current.push({
          timeUnit: nextTime,
          count: cpm,
          setHv: hv   // store the programmed HV, not the measured average
        });
      }
    }
  }, [ble.liveCountToken, ble.isConnected, presetTime]);


  // ── BLE HV history: rolling average of last 4 readings ──────────────────
  // First 4 seconds: show the current received HV (no lag from averaging).
  // Once 4 values are in the buffer: switch to the rolling 4-value average.
  
  // Returns the reference HV for storage:
  //   - First 4 BLE readings: returns the most recent value (no averaging lag)
  //   - After 4 readings: returns the rolling 4-value average
  //   - Not connected: falls back to simulated refHvRef
  const avgRefHv = () => {
    const buf = hvHistoryRef.current;
    if (!bleIsConnectedRef.current) return refHvRef.current;
    if (buf.length === 0) return hv;
    if (buf.length < 4) return buf[buf.length - 1];   // warm-up: current value
    return Math.round(buf.reduce((a, b) => a + b, 0) / buf.length); // steady: avg
  };


  useEffect(() => {
    countCallbackRef.current = (count) => {
      if (!isRunningRef.current) return;
      bleCpsRef.current = count;            // always track latest raw BLE CPS
    };
    return () => { countCallbackRef.current = null; };
  }, []);


  // ── Database ─────────────────────────────────────────────────────────────
  useEffect(() => {
    try {
      const db = SQLite.openDatabaseSync(DATABASE_NAME);
      dbRef.current = db;
      db.execSync(`
        CREATE TABLE IF NOT EXISTS measurements (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          serialNo INTEGER, value INTEGER, acqMode TEXT, presetTime INTEGER,
          numberOfReadings INTEGER, label TEXT, iterations INTEGER, dHv INTEGER,
          iterationResults TEXT, hv INTEGER, storeDataMode TEXT, outputRoute TEXT,
          detectorInput TEXT, powerInput TEXT,
          timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
        );
      `);
      const cols = [
        'ALTER TABLE measurements ADD COLUMN serialNo INTEGER;',
        'ALTER TABLE measurements ADD COLUMN iterationResults TEXT;',
        'ALTER TABLE measurements ADD COLUMN hv INTEGER;',
        'ALTER TABLE measurements ADD COLUMN storeDataMode TEXT;',
        'ALTER TABLE measurements ADD COLUMN outputRoute TEXT;',
        'ALTER TABLE measurements ADD COLUMN detectorInput TEXT;',
        'ALTER TABLE measurements ADD COLUMN powerInput TEXT;',
        'ALTER TABLE measurements ADD COLUMN fileName TEXT;',
      ];
      for (const sql of cols) { try { db.execSync(sql); } catch (_) { } }

      const rows = db.getAllSync('SELECT * FROM measurements ORDER BY serialNo ASC');
      if (rows && rows.length > 0) {
        const parsed = rows.map((r) => ({
          ...r,
          iterationResults: r.iterationResults ? JSON.parse(r.iterationResults) : [],
        }));
        setStoredReadings(parsed);
        nextSerialNoRef.current = parsed[parsed.length - 1].serialNo + 1;
        setRecallIndex(parsed.length - 1);
      }
    } catch (err) {
      console.error('DB init error:', err);
    }
  }, []);

  useEffect(() => {
    const g = setTimeout(() => setBootStage(BOOT_NUCLEONIX), 3000);
    const r = setTimeout(() => setBootStage(BOOT_READY), 6000);
    return () => { clearTimeout(g); clearTimeout(r); };
  }, []);

  useEffect(() => {
    return () => {
      if (okTimeoutRef.current) clearTimeout(okTimeoutRef.current);
      if (flashTimeoutRef.current) clearTimeout(flashTimeoutRef.current);
      if (blinkTimerRef.current) clearInterval(blinkTimerRef.current);
    };
  }, []);

  // Blink the 'A' indicator every 500 ms while counting
  useEffect(() => {
    if (isRunning) {
      blinkTimerRef.current = setInterval(() => setBlinkOn((v) => !v), 500);
    } else {
      if (blinkTimerRef.current) clearInterval(blinkTimerRef.current);
      setBlinkOn(true);
    }
    return () => { if (blinkTimerRef.current) clearInterval(blinkTimerRef.current); };
  }, [isRunning]);

  // ── Programming Session ──────────────────────────────────────────────────
  const beginProgrammingSession = () => {
    const snap = { acqMode, presetTime, iterations, dHv };
    programSessionRef.current = snap;
    setDraftAcqMode(snap.acqMode);
    setDraftDigits(numToDigits(snap.presetTime));
    setCursorPos(0);
    setDraftIterations(snap.iterations);
    setDraftDHv(snap.dHv);
  };

  const discardProgrammingSession = () => {
    const snap = programSessionRef.current;
    if (snap) {
      setDraftAcqMode(snap.acqMode);
      setDraftDigits(numToDigits(snap.presetTime));
      setDraftIterations(snap.iterations);
      setDraftDHv(snap.dHv);
    }
    setCursorPos(0);
    setActiveParamField(PARAM_FIELD_TIMER);
    programSessionRef.current = null;
    setProgSub(PROG_OFF);   // SAVE is now last; discard just exits
  };

  const commitProgrammingSession = () => {
    setAcqMode(draftAcqMode);
    setPresetTime(digitsToNum(draftDigits));
    setIterations(draftIterations);
    setDHv(draftDHv);
    setActiveParamField(PARAM_FIELD_TIMER);
    programSessionRef.current = null;
    if (okTimeoutRef.current) clearTimeout(okTimeoutRef.current);
    setProgSub(PROG_SHOW_OK);
    okTimeoutRef.current = setTimeout(() => {
      setProgSub(PROG_OFF);   // SAVE is last; after OK just exit
      okTimeoutRef.current = null;
    }, 1000);
  };

  // ── Flash Message ────────────────────────────────────────────────────────
  const showFlashMessage = (msg, duration = 1500) => {
    if (flashTimeoutRef.current) clearTimeout(flashTimeoutRef.current);
    setFlashMessage(msg);
    flashTimeoutRef.current = setTimeout(() => {
      setFlashMessage('');
      flashTimeoutRef.current = null;
    }, duration);
  };

  // ── Data Storage ─────────────────────────────────────────────────────────
  const appendStoredMeasurement = (measurement) => {
    const entry = { ...measurement, serialNo: nextSerialNoRef.current };
    try {
      const db = dbRef.current;
      if (!db) throw new Error('DB not ready');
      db.runSync(`INSERT INTO measurements (
        serialNo, value, acqMode, presetTime, numberOfReadings,
        label, iterations, dHv, iterationResults, hv,
        storeDataMode, outputRoute, detectorInput, powerInput
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
        entry.serialNo, entry.value, entry.acqMode, entry.presetTime, entry.numberOfReadings,
        'SP', entry.iterations, entry.dHv, JSON.stringify(entry.iterationResults || []), entry.hv,
        entry.storeDataMode, entry.outputRoute, entry.detectorInput, entry.powerInput,
      ]);
    } catch (err) { console.error('Store error:', err); }
    nextSerialNoRef.current += 1;
    setStoredReadings((prev) => [...prev, entry]);
    setRecallIndex(storedReadings.length);
    return entry;
  };

  const queueMeasurement = (value) => {
    const m = {
      value, acqMode,
      presetTime: (acqMode === 'CPS' || acqMode === 'CPM') ? elapsedTimeRef.current : presetTime,
      numberOfReadings: storedReadings.length,
      iterations, dHv,
      iterationResults: [...iterationResultsRef.current],
      hv, storeDataMode, outputRoute,
      detectorInput: rearPanelConfigRef.current.detectorInput,
      powerInput: rearPanelConfigRef.current.powerInput,
    };
    if (storeDataMode === STORE_MODE_AUTO) {
      appendStoredMeasurement(m);
      setPendingMeasurement(null);
    } else {
      setPendingMeasurement(m);
    }
  };

  // Helper to finalize iteration/run.
  // countsRef.current holds the accumulated total in both BLE and sim modes.
  const finalizeIteration = (overrideCount) => {
    const iterationCount = typeof overrideCount === 'number' ? overrideCount : countsRef.current;
    iterationResultsRef.current.push({ count: iterationCount, setHv: hv });  // store programmed HV

    // ── Save this iteration as its own separate DB entry immediately ──
    const iterMeasurement = {
      value: iterationCount,
      acqMode,
      presetTime,
      numberOfReadings: storedReadings.length,
      iterations: 1,          // each row represents a single iteration
      dHv,
      iterationResults: [{ count: iterationCount, setHv: hv }],  // programmed HV
      hv,
      storeDataMode,
      outputRoute,
      detectorInput: rearPanelConfigRef.current.detectorInput,
      powerInput: rearPanelConfigRef.current.powerInput,
    };
    if (storeDataMode === STORE_MODE_AUTO) {
      appendStoredMeasurement(iterMeasurement);
    } else {
      setPendingMeasurement(iterMeasurement); // overwrite pending; user stores manually
    }

    // Measurement complete — freeze display on the final count and stop running.
    // Do NOT automatically start the next iteration. The app WAITS for the user to press START again.
    displayedCountsRef.current = iterationCount;
    setDisplayedCounts(iterationCount);
    setFinalResult(iterationCount);
    setCurrentIteration(0);
    setIsRunning(false);

    if (bleIsConnectedRef.current) {
      ble.stopCollecting();
      ble.clearQueue();
    }
  };

  // ── Counting loop (Handles simulation ticks or flushes BLE frames) ────────
  useEffect(() => {
    if (!isRunning) return;

    intervalRef.current = setInterval(() => {
      if (bleIsConnectedRef.current) {
        // BLE mode: timing/display/stop are fully driven by the ble.liveCountToken useEffect.
        // The interval timer here only runs as a background task to flush the frame queue
        // (to keep it clean).
        ble.flushFrames();
      } else {
        // Simulated mode: local ticker
        const simTick = Math.floor(COUNT_RATE + (Math.random() - 0.5) * 40);

        if (acqMode === 'PRESET_TIME') {
          countsRef.current += simTick;
          setCounts(countsRef.current);
          displayedCountsRef.current = countsRef.current;
          setDisplayedCounts(countsRef.current);
          setRunningTotal((r) => r + simTick);

          elapsedTimeRef.current += 1;
          const nextTime = elapsedTimeRef.current;
          setElapsedTime(nextTime);

          if (nextTime >= presetTime) {
            clearInterval(intervalRef.current);
            finalizeIteration(countsRef.current);
          }
        } else if (acqMode === 'CPS') {
          displayedCountsRef.current = simTick;
          setDisplayedCounts(simTick);
          setCounts(simTick);
          lastKnownCpsRef.current = simTick;
          
          elapsedTimeRef.current += 1;
          const nextTime = elapsedTimeRef.current;
          setElapsedTime(nextTime);
          iterationResultsRef.current.push({ timeUnit: nextTime, count: simTick, setHv: hv });  // programmed HV
        } else if (acqMode === 'CPM') {
          lastKnownCpsRef.current = simTick;
          cpmHistoryRef.current.push(simTick);
          
          elapsedTimeRef.current += 1;
          const nextTime = elapsedTimeRef.current;
          setElapsedTime(nextTime);

          if (cpmHistoryRef.current.length % 5 === 0) {
            const last5 = cpmHistoryRef.current.slice(-5);
            const avg = last5.reduce((a, b) => a + b, 0) / last5.length;
            const cpm = Math.round(avg * 60);
            displayedCountsRef.current = cpm;
            setDisplayedCounts(cpm);
            iterationResultsRef.current.push({ timeUnit: nextTime, count: cpm, setHv: hv });  // programmed HV
          }
        }
      }
    }, 1000);

    return () => clearInterval(intervalRef.current);
  }, [isRunning, acqMode, presetTime, iterations, iterationRestartToken, hv, storeDataMode, outputRoute, ble.isConnected]);

  // ── RECALL File Search Handler ────────────────────────────────────────────
  const handleRecallSearch = (inputName) => {
    const targetName = (inputName || recallSearchInput).trim();
    if (!targetName) return;

    try {
      const db = dbRef.current;
      if (!db) {
        setRecallSearchModalVisible(false);
        setFileNotFoundName(targetName);
        setFileNotFoundModalVisible(true);
        return;
      }
      const rows = db.getAllSync(
        'SELECT * FROM measurements WHERE UPPER(fileName) = UPPER(?) ORDER BY serialNo ASC, id ASC',
        [targetName]
      );

      if (!rows || rows.length === 0) {
        setRecallSearchModalVisible(false);
        setFileNotFoundName(targetName);
        setFileNotFoundModalVisible(true);
        return;
      }

      const formatted = rows.map((r, idx) => {
        const iterResults = r.iterationResults ? JSON.parse(r.iterationResults) : [];
        const countVal = (iterResults.length > 0 && typeof iterResults[0] === 'object')
          ? iterResults[0].count
          : r.value;
        const hvVal = (iterResults.length > 0 && typeof iterResults[0] === 'object' && iterResults[0].setHv)
          ? iterResults[0].setHv
          : r.hv;
        return {
          serialNo: `SN${String(r.serialNo || idx + 1).padStart(4, '0')}`,
          iter: String(r.iterations || idx + 1),
          hv: `${String(hvVal || 0).padStart(4, '0')}V`,
          time: String(r.presetTime || 0).padStart(4, '0'),
          count: String(countVal || 0).padStart(6, '0'),
        };
      });

      setRecallTableData(formatted);
      setRecallTableFileName(targetName);
      setRecallSearchModalVisible(false);
      setRecallTableModalVisible(true);
    } catch (err) {
      console.error('Recall search error:', err);
      setRecallSearchModalVisible(false);
      setFileNotFoundName(targetName);
      setFileNotFoundModalVisible(true);
    }
  };

  // ── PROG ─────────────────────────────────────────────────────────────────
  const handlePROG = () => {
    if (isRunning || bootStage !== BOOT_READY) return;
    if (progSub === PROG_SHOW_OK || flashMessage) return;

    if (progSub === PROG_OFF) { beginProgrammingSession(); setProgSub(PROG_ACQ_SELECT); return; }
    if (progSub === PROG_ACQ_SELECT) {
      if (draftAcqMode === 'CPS' || draftAcqMode === 'CPM') { setDraftHvDigits(numToDigits(hv)); setHvCursorPos(0); setProgSub(PROG_SET_HV); }
      else { setCursorPos(0); setProgSub(PROG_TIME_ADJUST); setActiveParamField(PARAM_FIELD_TIMER); }
      return;
    }
    // READING step removed — TIME_ADJUST goes directly to SET_HV
    if (progSub === PROG_TIME_ADJUST) { setDraftHvDigits(numToDigits(hv)); setHvCursorPos(0); setProgSub(PROG_SET_HV); return; }
    // ITERATION step removed — handled internally; user only sets STEP (DHV)
    if (progSub === PROG_SET_HV) {
      const newHv = digitsToNum(draftHvDigits);
      if (newHv > MAX_HV) {
        showFlashMessage('Maximum HV is 1250 V', 2000);
        return;
      }
      setHv(newHv);
      if (ble.isConnected) {
        const cmd = `STHV ${newHv}!`;
        ble.sendCommand(cmd).then((ok) => {
          if (ok) {
            showFlashMessage(`HV SET: ${newHv}V`);
            console.log('[BLE] STHV sent — waiting for SRT before collecting frames');
          } else {
            showFlashMessage('HV CMD FAILED');
          }
        });
      }
      if (draftAcqMode === 'CPS' || draftAcqMode === 'CPM') setProgSub(PROG_DATA_STORE);
      else { setProgSub(PROG_DHV_ADJUST); setActiveParamField(PARAM_FIELD_DHV); }
      return;
    }
    if (progSub === PROG_DHV_ADJUST) { setProgSub(PROG_DATA_STORE); return; }  // data subs first
    if (progSub === PROG_DATA_STORE) { setProgSub(PROG_DATA_OUTPUT); return; }  // Save step before recall
    if (progSub === PROG_DATA_OUTPUT) {
      setRecallSearchInput('');
      setProgSub(PROG_DATA_RECALL);
      return;
    }
    if (progSub === PROG_DATA_RECALL) { setProgSub(PROG_DATA_ERASE); return; }
    if (progSub === PROG_DATA_ERASE) { setProgSub(PROG_SAVE_CONFIRM); return; }  // SAVE is last
    if (progSub === PROG_SAVE_CONFIRM) { discardProgrammingSession(); }            // PROG → discard & exit
  };

  // ── Erase (defined here so handleUp/Down can reference it) ──────────────
  const handleEraseData = () => {
    if (progSub !== PROG_DATA_ERASE) return;
    try {
      dbRef.current?.runSync('DELETE FROM measurements');
      dbRef.current?.runSync("DELETE FROM sqlite_sequence WHERE name='measurements';");
    } catch (err) { console.error('Erase error:', err); }
    setStoredReadings([]);
    setPendingMeasurement(null);
    setRecallIndex(-1);
    nextSerialNoRef.current = 1;
    showFlashMessage('MEMORY CLEARED');
    setProgSub(PROG_OFF);
  };

  // ── ▲ / ▼ ────────────────────────────────────────────────────────────────
  const handleUp = () => {
    if (isRunning || bootStage !== BOOT_READY || flashMessage) return;
    if (progSub === PROG_DATA_STORE) { setStoreDataMode((m) => m === STORE_MODE_AUTO ? STORE_MODE_MANUAL : STORE_MODE_AUTO); return; }
    if (progSub === PROG_DATA_OUTPUT) { exportIterationsToExcel(); return; }   // ▲ = export iterations to Excel
    if (progSub === PROG_DATA_RECALL) {
      setRecallSearchModalVisible(true);
      return;
    }
    if (progSub === PROG_DATA_ERASE) { handleEraseData(); return; }
    if (progSub === PROG_SET_HV) {
      setDraftHvDigits((p) => {
        const n = [...p];
        n[hvCursorPos] = hvCursorPos === 0 ? (n[hvCursorPos] + 1) % 2 : (n[hvCursorPos] + 1) % 10;
        return n;
      });
      return;
    }
    if (progSub === PROG_ACQ_SELECT) { setDraftAcqMode((m) => ACQ_MODE_ORDER[(ACQ_MODE_ORDER.indexOf(m) + 1) % ACQ_MODE_ORDER.length]); }
    else if (progSub === PROG_TIME_ADJUST) { setDraftDigits((p) => { const n = [...p]; n[cursorPos] = (n[cursorPos] + 1) % 10; return n; }); }
    else if (progSub === PROG_DHV_ADJUST) { setDraftDHv((v) => Math.min(v + 5, 100)); }
    else if (progSub === PROG_SAVE_CONFIRM) { commitProgrammingSession(); }
  };

  const handleDown = () => {
    if (isRunning || bootStage !== BOOT_READY || flashMessage) return;
    if (progSub === PROG_DATA_STORE) { setStoreDataMode((m) => m === STORE_MODE_AUTO ? STORE_MODE_MANUAL : STORE_MODE_AUTO); return; }
    if (progSub === PROG_DATA_OUTPUT) { setOutputRoute((r) => r === OUTPUT_ROUTE_USB ? OUTPUT_ROUTE_PRINTER : OUTPUT_ROUTE_USB); return; }  // ▼ = toggle route
    if (progSub === PROG_DATA_RECALL) {
      setRecallSearchModalVisible(true);
      return;
    }
    if (progSub === PROG_DATA_ERASE) { handleEraseData(); return; }
    if (progSub === PROG_SET_HV) {
      setHvCursorPos((p) => (p === 0 ? 3 : p - 1));
      return;
    }
    if (progSub === PROG_ACQ_SELECT) { setDraftAcqMode((m) => ACQ_MODE_ORDER[(ACQ_MODE_ORDER.indexOf(m) - 1 + ACQ_MODE_ORDER.length) % ACQ_MODE_ORDER.length]); }
    else if (progSub === PROG_TIME_ADJUST) { setCursorPos((p) => (p === 0 ? 3 : p - 1)); }
    else if (progSub === PROG_DHV_ADJUST) { setDraftDHv((v) => Math.max(v - 5, 0)); }
    else if (progSub === PROG_SAVE_CONFIRM) { commitProgrammingSession(); }
  };

  // ── START / STOP ─────────────────────────────────────────────────────────
  const handleSRT = () => {
    if (isRunning || bootStage !== BOOT_READY || flashMessage) return;
    if (progSub !== PROG_OFF && progSub !== PROG_DHV_ADJUST) return;

    if (!rearPanelConfigRef.current.powerConnected || !rearPanelConfigRef.current.detectorConnected) {
      Alert.alert('Rear Panel Check', 'Connect +12V adaptor power and the G.M. detector on the MHV socket.');
      return;
    }

    if (progSub === PROG_DHV_ADJUST) {
      // Automatically save/confirm programmed settings internally when START is pressed after SET STEP HV
      setAcqMode(draftAcqMode);
      setPresetTime(digitsToNum(draftDigits));
      setIterations(draftIterations);
      setDHv(draftDHv);
      setActiveParamField(PARAM_FIELD_TIMER);
      programSessionRef.current = null;
      setProgSub(PROG_OFF);

      // Reset set-local serial number so that starting iteration is SN0001
      setSnRef.current = 0;
    }

    // ── Apply HV STEP on START press ─────────────────────────────────────────
    const stepIncrement = progSub === PROG_DHV_ADJUST ? draftDHv : dHv;
    const targetHv = hv + stepIncrement;
    if (targetHv > MAX_HV) {
      showFlashMessage('Maximum HV is 1250 V', 2000);
      return;
    }

    if (stepIncrement > 0) {
      setHv(targetHv);
      if (ble.isConnected) {
        const cmd = `STHV ${targetHv}!`;
        ble.sendCommand(cmd).then((ok) => {
          if (ok) console.log(`[BLE] START HV stepped to: ${targetHv}V`);
          else console.warn('[BLE] START STHV failed');
        });
      }
    }

    setCounts(0); countsRef.current = 0; displayedCountsRef.current = 0; setDisplayedCounts(0);
    setFinalResult(null); setIterGapSnapshot(null);
    elapsedTimeRef.current = 0; setElapsedTime(0); setRunningTotal(0);
    windowCountsRef.current = 0; windowElapsedRef.current = 0; cpmHistoryRef.current = [];
    iterationResultsRef.current = [];
    lastKnownCpsRef.current = 0; rawBleCpsRef.current = 0;
    hvHistoryRef.current = [];
    setCurrentIteration(0);
    programSessionRef.current = null;
    setProgSub(PROG_OFF);
    // Increment set-local serial number on each START press
    setSnRef.current += 1;
    setSetSerialNo(setSnRef.current);
    setIsRunning(true);
    // ── Send SRTC and enable frame collection ─────────────────────────────
    // startCollecting() is called BEFORE sendCommand so the gate is open
    // before the BLE ATT write-response round-trip (~150 ms). The firmware
    // starts streaming immediately after receiving SRTC; opening the gate
    // first prevents the first 1-2 frames being dropped against a closed gate.
    if (ble.isConnected) {
      ble.clearQueue();
      ble.startCollecting();          // open gate NOW — before ATT round-trip
      ble.sendCommand('SRTC!').then((ok) => {
        if (!ok) {
          console.warn('[BLE] SRTC command failed — closing gate');
          ble.stopCollecting();        // command failed: close gate to prevent stale frames
        } else {
          console.log('[BLE] SRTC sent — frame collection active');
        }
      });
    } else {
      // Simulated mode: always clear queue
      ble.clearQueue();
    }
  };

  const handleSTP = () => {
    if (!isRunning) {
      // STOP pressed while not running = "new set" signal: reset set-local serial number
      setSnRef.current = 0;
      setSetSerialNo(0);
      return;
    }
    clearInterval(intervalRef.current);

    if (bleIsConnectedRef.current) {
      ble.stopCollecting();
      ble.clearQueue();
    }

    if (acqMode === 'CPS') {
      // Last recorded per-second count (raw CPS value, no summation)
      const lastCount = iterationResultsRef.current.length > 0
        ? iterationResultsRef.current[iterationResultsRef.current.length - 1].count ?? 0
        : displayedCountsRef.current;
      setFinalResult(lastCount);
      queueMeasurement(lastCount);
    } else if (acqMode === 'CPM') {
      const last5 = cpmHistoryRef.current.slice(-5);
      const avg = last5.length > 0 ? last5.reduce((a, b) => a + b, 0) / last5.length : 0;
      const cpmFinal = Math.round(avg * 60);
      setFinalResult(cpmFinal);
      queueMeasurement(cpmFinal);
    } else if (acqMode === 'PRESET_TIME') {
      // Early manual stop — show the current iteration's partial count only
      const partialCount = countsRef.current;
      setFinalResult(partialCount);
      // Save the partial current iteration if it has any elapsed time
      if (elapsedTimeRef.current > 0) {
        queueMeasurement(partialCount);
      }
    }

    setIsRunning(false);
    // ── Send STOP command to detector ───────────────────────────────────────
    if (ble.isConnected) {
      ble.sendCommand('STPC!').then((ok) => {
        if (!ok) console.warn('[BLE] STPC command failed');
        else console.log('[BLE] STPC sent');
      });
    }
  };

  // ── STORE ────────────────────────────────────────────────────────────────
  const handleSTORE = () => {
    // During SET_HV: STORE toggles the step size between 30V and 50V
    if (progSub === PROG_SET_HV) { setHvStep((s) => s === 30 ? 50 : 30); return; }
    if (bootStage !== BOOT_READY || isRunning || progSub !== PROG_OFF || flashMessage) return;
    if (storeDataMode === STORE_MODE_MANUAL) {
      if (!pendingMeasurement) { showFlashMessage('NO DATA TO STORE'); return; }
      appendStoredMeasurement(pendingMeasurement);
      setPendingMeasurement(null);
      showFlashMessage('DATA STORED');
    } else {
      showFlashMessage('AUTO STORE ENABLED');
    }
  };

  // handleEraseData is defined above (before handleUp/handleDown)

  const handleExportDB = async () => {
    try {
      if (dbRef.current) { try { dbRef.current.execSync('PRAGMA wal_checkpoint(TRUNCATE);'); } catch (_) { } }
      const uri = `${FileSystem.documentDirectory}SQLite/${DATABASE_NAME}`;
      const info = await FileSystem.getInfoAsync(uri);
      if (!info.exists) { Alert.alert('Export Error', 'No database found.'); return; }
      if (Platform.OS === 'android') {
        const perm = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync(
          'content://com.android.externalstorage.documents/tree/primary%3ADownload'
        );
        if (perm.granted && perm.directoryUri) {
          try {
            const files = await FileSystem.StorageAccessFramework.readDirectoryAsync(perm.directoryUri);
            for (const f of files) { if (f.endsWith(DATABASE_NAME)) await FileSystem.deleteAsync(f, { idempotent: true }); }
          } catch (_) { }
          const tgt = await FileSystem.StorageAccessFramework.createFileAsync(perm.directoryUri, DATABASE_NAME, 'application/x-sqlite3');
          const b64 = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 });
          await FileSystem.writeAsStringAsync(tgt, b64, { encoding: FileSystem.EncodingType.Base64 });
          Alert.alert('Export Complete', `${DATABASE_NAME} saved.`);
          return;
        }
      }
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(uri, { mimeType: 'application/x-sqlite3', dialogTitle: 'Export GM Database', UTI: 'public.database' });
      } else {
        Alert.alert('Export Error', 'Sharing not available.');
      }
    } catch (err) { Alert.alert('Export Failed', err.message); }
  };

  // ── Export iteration results to Excel (.xlsx) ─────────────────────────────
  // Step 1: build the workbook and show the rename modal.
  // Step 2: doExport() is called when the user confirms the filename.
  const exportIterationsToExcel = () => {
    if (storedReadings.length === 0) {
      Alert.alert('No Data', 'There are no stored measurements to export.');
      return;
    }

    // Build flat row list
    const rows = [];
    for (const m of storedReadings) {
      const results = m.iterationResults || [];
      if (results.length === 0) {
        rows.push({
          'S.No': m.serialNo ?? '',
          'Iteration': 1,
          'Count': m.value ?? '',
          'HV (V)': m.hv ?? '',
          'Preset Time (s)': m.presetTime ?? '',
          'ACQ Mode': m.acqMode ?? '',
          'Timestamp': m.timestamp ?? '',
        });
      } else {
        results.forEach((r, idx) => {
          rows.push({
            'S.No': m.serialNo ?? '',
            'Iteration': idx + 1,
            'Count': r.count ?? '',
            'HV (V)': r.setHv ?? m.hv ?? '',
            'Preset Time (s)': m.presetTime ?? '',
            'ACQ Mode': m.acqMode ?? '',
            'Timestamp': m.timestamp ?? '',
          });
        });
      }
    }

    // Build workbook
    const ws = XLSX.utils.json_to_sheet(rows);
    ws['!cols'] = [
      { wch: 6 },   // S.No
      { wch: 10 },  // Iteration
      { wch: 10 },  // Count
      { wch: 8 },   // HV (V)
      { wch: 16 },  // Preset Time
      { wch: 14 },  // ACQ Mode
      { wch: 22 },  // Timestamp
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Iteration Results');
    const b64 = XLSX.write(wb, { type: 'base64', bookType: 'xlsx' });

    // Stash b64 and show rename modal
    exportPendingRef.current = b64;
    setExportFileName('');
    setExportModalVisible(true);
  };

  // Called when the user confirms the filename in the modal
  const doExport = async () => {
    const rawName = exportFileName.trim();
    const isValidFormat = /^[A-Za-z0-9]{4}\.[A-Za-z0-9]{5}$/.test(rawName);

    if (!isValidFormat) {
      Alert.alert(
        'Invalid file name.',
        'Format must be XXXX.XXXXX'
      );
      return; // Keep modal open, stay on filename input screen
    }

    setExportModalVisible(false);
    const b64 = exportPendingRef.current;
    exportPendingRef.current = null;

    // Associate saved measurement set with exact validated filename in database
    try {
      if (dbRef.current) {
        dbRef.current.runSync(
          'UPDATE measurements SET fileName = ? WHERE fileName IS NULL OR fileName = ""',
          [rawName]
        );
      }
      setStoredReadings((prev) =>
        prev.map((item) => ({ ...item, fileName: item.fileName || rawName }))
      );
    } catch (err) {
      console.error('DB update fileName error:', err);
    }

    if (!b64) return;
    const fileName = `${rawName}.xlsx`;

    try {
      const localUri = `${FileSystem.cacheDirectory}${fileName}`;
      await FileSystem.writeAsStringAsync(localUri, b64, { encoding: FileSystem.EncodingType.Base64 });

      // On Android: try to save to Downloads via SAF; fall back to Share sheet
      if (Platform.OS === 'android') {
        const perm = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync(
          'content://com.android.externalstorage.documents/tree/primary%3ADownload'
        );
        if (perm.granted && perm.directoryUri) {
          const tgt = await FileSystem.StorageAccessFramework.createFileAsync(
            perm.directoryUri,
            fileName,
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          );
          await FileSystem.writeAsStringAsync(tgt, b64, { encoding: FileSystem.EncodingType.Base64 });
          Alert.alert('Export Complete', `Saved to Downloads:\n${fileName}`);
          return;
        }
      }

      // iOS or SAF declined: use the system share sheet
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(localUri, {
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          dialogTitle: 'Export Iteration Results',
          UTI: 'com.microsoft.excel.xlsx',
        });
      } else {
        Alert.alert('Export Error', 'Sharing is not available on this device.');
      }
    } catch (err) {
      Alert.alert('Export Failed', err.message);
      console.error('[Excel] Export error:', err);
    }
  };

  // ── Derived values ────────────────────────────────────────────────────────
  const remainingTime = acqMode === 'PRESET_TIME'
    ? Math.max(presetTime - elapsedTime, 0)
    : acqMode === 'CPM' ? Math.max(60 - windowElapsedRef.current, 0) : 0;

  // displayResult: applies the correct formula for each mode, live and after stop.
  //   PRESET_TIME → running cumulative total (sum across all ticks)
  //   CPS         → latest raw per-second reading (no summation)
  //   CPM         → last 5-second window × 12  (displayedCounts already holds this)
  const _liveDisplay = acqMode === 'PRESET_TIME'
    ? counts                // PRESET_TIME: show current iteration's count
    : acqMode === 'CPS'
      ? displayedCounts     // CPS: raw current per-second value (no accumulation)
      : displayedCounts;    // CPM: 5-sec window × 12, already computed in interval

  // During the 3-second inter-iteration gap: freeze display to the just-finished iteration
  const displayResult = isRunning
    ? (iterGapSnapshot !== null ? iterGapSnapshot.count : _liveDisplay)
    : (finalResult !== null ? finalResult : counts);  // fallback before first run

  const isBooting = bootStage !== BOOT_READY;
  const isProgOn = progSub !== PROG_OFF;
  const isDataSubMode = PROG_DATA_SUBS.includes(progSub);
  const isProgEditMode = isProgOn && !isDataSubMode && progSub !== PROG_SHOW_OK;
  const memoryCount = storedReadings.length;
  const currentRecallEntry = recallIndex >= 0 ? storedReadings[recallIndex] : null;
  const displayAcqMode = isProgEditMode ? draftAcqMode : acqMode;
  const draftPresetTime = digitsToNum(draftDigits);

  const formatCounts = (n) => String(n).padStart(6, '0');
  const formatPRTime = (n) => String(n).padStart(4, '0');
  const formatHV4 = (n) => typeof n === 'number' ? String(n).padStart(4, '0') : '----';

  // Recall computed values
  // PRESET_TIME → sum of all iteration counts
  // CPM → average of all minute counts
  // CPS → average of all second counts
  const recallDisplayCount = currentRecallEntry ? (() => {
    const r = currentRecallEntry.iterationResults || [];
    if (currentRecallEntry.acqMode === 'PRESET_TIME' && r.length > 0)
      return r.reduce((a, b) => a + (typeof b === 'object' ? b.count : b), 0);
    if ((currentRecallEntry.acqMode === 'CPM' || currentRecallEntry.acqMode === 'CPS') && r.length > 0) {
      const total = r.reduce((a, b) => a + (typeof b === 'object' ? b.count : b), 0);
      return Math.round(total / r.length);
    }
    return currentRecallEntry.value;
  })() : 0;

  // Iteration-aware count for recall display: shows each iteration's value when navigating
  const recallIterCount = (() => {
    if (!currentRecallEntry) return 0;
    const r = currentRecallEntry.iterationResults || [];
    if (r.length > 1 && recallIterIndex >= 0 && recallIterIndex < r.length) {
      const item = r[recallIterIndex];
      return typeof item === 'object' ? item.count : item;
    }
    return recallDisplayCount;
  })();

  // Average ref HV across all stored iteration results for this record
  const recallAvgRefHv = currentRecallEntry ? (() => {
    const r = currentRecallEntry.iterationResults || [];
    const hvVals = r
      .map((item) => (typeof item === 'object' ? item.setHv : null))
      .filter((v) => typeof v === 'number');
    if (hvVals.length === 0) return currentRecallEntry.hv;  // fall back to stored HV
    return Math.round(hvVals.reduce((a, b) => a + b, 0) / hvVals.length);
  })() : null;

  // Set-local serial number: SN0000 at start/reset, increments on each START press
  const snStr = String(setSerialNo).padStart(4, '0');
  const ptStr = isRunning ? formatPRTime(remainingTime) : formatPRTime(presetTime);

  // PROG sub-mode icon — 9-step cycle (READING and ITERATION removed)
  const progSubIcon =
    progSub === PROG_ACQ_SELECT ? '①' : progSub === PROG_TIME_ADJUST ? '②'
      : progSub === PROG_SET_HV ? '③' : progSub === PROG_DHV_ADJUST ? '④'
        : progSub === PROG_DATA_STORE ? '⑤' : progSub === PROG_DATA_OUTPUT ? '⑥'
          : progSub === PROG_DATA_RECALL ? '⑦' : progSub === PROG_DATA_ERASE ? '⑧'
            : progSub === PROG_SAVE_CONFIRM ? '⑨' : '✓';

  // Hint bar
  const progLabel =
    isBooting ? 'Boot sequence in progress'
      : flashMessage ? flashMessage
        : progSub === PROG_ACQ_SELECT ? '▲ / ▼ → Select ACQ Mode  ·  PROG → Next'
          : progSub === PROG_TIME_ADJUST ? '▲ → Increment digit  ·  ▼ → Move cursor  ·  PROG → Next'
            : progSub === PROG_DHV_ADJUST ? '▲/▼ set HV STEP (0–100 V, 5 V steps)  ·  PROG → Next'
              : progSub === PROG_SAVE_CONFIRM ? '▲ or ▼ → SAVE  ·  PROG → Discard & Continue'
                : progSub === PROG_SHOW_OK ? 'Settings saved!'
                  : progSub === PROG_DATA_STORE ? '▲ / ▼ → Toggle AUTO/MANUAL  ·  PROG → Next'
                    : progSub === PROG_DATA_OUTPUT ? '▲ → SAVE DATA  ·  ▼ → Change route  ·  PROG → Skip'
                      : progSub === PROG_DATA_RECALL ? '▲ / ▼ → Navigate experiments  ·  PROG → Next'
                        : progSub === PROG_DATA_ERASE ? '▲ or ▼ → CONFIRM ERASE  ·  PROG → Cancel erase'
                          : progSub === PROG_SET_HV ? `▲ +${hvStep}V  ·  ▼ -${hvStep}V  ·  STORE ⇄ ${hvStep === 30 ? 50 : 30}V step  ·  PROG → Next`
                            : storeDataMode === STORE_MODE_MANUAL
                              ? 'STORE → save pending  ·  PROG → programming mode'
                              : 'PROG → enter programming mode  ·  STOP → new set (reset SN)';

  // ─── Render ───────────────────────────────────────────────────────────────
  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar barStyle="dark-content" backgroundColor={DEVICE_BG} />

      <View style={styles.outerPanel}>

        {/* ── Title ─────────────────────────────────────────────────────── */}
        <Text style={styles.deviceTitle}>G.M COUNTING SYSTEM (AT)</Text>

        {/* ── BLE Status Indicator (Premium pill) ───────────────────────── */}
        {!ble.isConnected && (
          <View style={styles.bleRegionOuter}>
            <View style={styles.bleRegion}>
              {isBleMenuOpen ? (
                <TouchableOpacity onPress={() => ble.startScan()} activeOpacity={0.7} style={styles.bleRegionTouch}>
                  <Text style={ble.isScanning ? styles.bleRegionTextHighlight : styles.bleRegionTextAction}>
                    {ble.isScanning ? '◉  SCANNING...' : '▶  START SCAN'}
                  </Text>
                </TouchableOpacity>
              ) : (
                <TouchableOpacity onPress={() => setIsBleMenuOpen(true)} activeOpacity={0.7} style={styles.bleRegionTouch}>
                  <Text style={styles.bleRegionText}>◎  NOT CONNECTED</Text>
                </TouchableOpacity>
              )}
            </View>
          </View>
        )}

        {/* ── LCD Display ───────────────────────────────────────────────── */}
        <View style={styles.lcdOuter}>
          <View style={styles.lcdScreen}>

            {/* Boot */}
            {isBooting && (
              <View style={styles.lcdOverlay}>
                <Text style={styles.lcdBootText}>
                  {bootStage === BOOT_GEIGER ? 'GEIGER COUNTING' : 'NUCLEONIX SYSTEMS'}
                </Text>
              </View>
            )}

            {/* Flash message */}
            {!isBooting && flashMessage !== '' && (
              <View style={styles.lcdOverlay}>
                <Text style={styles.lcdFlashText}>{flashMessage}</Text>
              </View>
            )}

            {/* ══ BLE DEVICE LIST (inside LCD) ══ */}
            {!isBooting && flashMessage === '' && isBleMenuOpen && !ble.isConnected && (
              <View style={[styles.lcdOverlay, { paddingHorizontal: 14, paddingVertical: 8, backgroundColor: '#c8ce1a', alignItems: 'stretch' }]}>
                {/* Header */}
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', borderBottomWidth: 2, borderBottomColor: '#8a9000', paddingBottom: 5, marginBottom: 6 }}>
                  <Text style={{ fontFamily: MONO, fontWeight: '900', fontSize: 14, color: '#2a2e00', letterSpacing: 2 }}>
                    ◆ BLE DEVICES ({ble.foundDevices.length})
                  </Text>
                  <TouchableOpacity onPress={() => setIsBleMenuOpen(false)} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                    <Text style={{ fontFamily: MONO, fontWeight: '900', fontSize: 12, color: '#6a0000', letterSpacing: 1 }}>[ESC]</Text>
                  </TouchableOpacity>
                </View>

                {ble.foundDevices.length === 0 ? (
                  <Text style={{ fontFamily: MONO, fontSize: 14, color: '#2a2e00', textAlign: 'center', marginTop: 14, opacity: 0.75, letterSpacing: 1 }}>
                    {ble.isScanning ? 'Scanning...' : 'No devices found.\nTap START SCAN.'}
                  </Text>
                ) : (
                  <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false}>
                    {ble.foundDevices.map((d, i) => (
                      <View key={d.id} style={styles.bleDeviceRow}>
                        {/* Name + Address */}
                        <View style={{ flex: 1, marginRight: 8 }}>
                          <Text
                            style={{ fontFamily: MONO, fontWeight: '900', fontSize: 15, color: '#0a0d00', letterSpacing: 0.5 }}
                            numberOfLines={1}
                          >
                            {i + 1}. {d.name || 'Unknown'}
                          </Text>
                          <Text
                            style={{ fontFamily: MONO, fontSize: 11, color: '#3a4000', letterSpacing: 0.3, marginTop: 1 }}
                            numberOfLines={1}
                          >
                            {d.id || 'No address'}
                          </Text>
                        </View>
                        {/* Connect button */}
                        <TouchableOpacity
                          style={styles.bleConnectBtn}
                          onPress={() => { ble.connectToDevice(d.id); setIsBleMenuOpen(false); }}
                        >
                          <Text style={styles.bleConnectBtnText}>CONNECT</Text>
                        </TouchableOpacity>
                      </View>
                    ))}
                  </ScrollView>
                )}
              </View>
            )}

            {/* ══ DATA_STORE ══ */}
            {!isBooting && flashMessage === '' && !isBleMenuOpen && progSub === PROG_DATA_STORE && (
              <View style={styles.lcdOverlay}>
                <View style={styles.lcdPhysRow}>
                  <Text style={styles.lcdPhysLeft}>STORE</Text>
                  <Text style={styles.lcdPhysRight}>HV     </Text>
                </View>
                <View style={styles.lcdPhysRow}>
                  <Text style={styles.lcdPhysLeft}>{storeDataMode}</Text>
                  <Text style={styles.lcdPhysRight}>{formatHV4(hv)}   </Text>
                </View>
              </View>
            )}

            {/* ══ DATA_OUTPUT (SAVE DATA) ══ */}
            {!isBooting && flashMessage === '' && !isBleMenuOpen && progSub === PROG_DATA_OUTPUT && (
              <View style={styles.lcdOverlay}>
                <View style={styles.lcdPhysRow}>
                  <Text style={styles.lcdPhysLeft}>SAVE?</Text>
                  <Text style={styles.lcdPhysRight}>HV     </Text>
                </View>
                <View style={styles.lcdPhysRow}>
                  <Text style={styles.lcdPhysLeft}>DATA</Text>
                  <Text style={styles.lcdPhysRight}>{formatHV4(hv)}   </Text>
                </View>
              </View>
            )}

            {/* ══ DATA_RECALL ══ */}
            {!isBooting && flashMessage === '' && !isBleMenuOpen && progSub === PROG_DATA_RECALL && (
              <View style={styles.lcdOverlay}>
                <View style={styles.lcdPhysRow}>
                  <Text style={styles.lcdPhysLeft}>RECALL</Text>
                </View>
                <View style={styles.lcdPhysRow}>
                  <Text style={styles.lcdPhysLeft}>
                    {currentRecallEntry
                      ? String(currentRecallEntry.serialNo).padStart(4, '0')
                      : '----'}
                  </Text>
                </View>
              </View>
            )}

            {/* ══ DATA_ERASE ══ */}
            {!isBooting && flashMessage === '' && !isBleMenuOpen && progSub === PROG_DATA_ERASE && (
              <View style={styles.lcdOverlay}>
                <Text style={[styles.lcdPhysLeft, { fontSize: 34, letterSpacing: 4, textAlign: 'center', width: '100%', marginVertical: 10 }]}>Erase?</Text>
              </View>
            )}

            {/* ══ SET_HV ══ */}
            {!isBooting && flashMessage === '' && !isBleMenuOpen && progSub === PROG_SET_HV && (
              <View style={styles.lcdOverlay}>
                <View style={[styles.lcdPhysRow, { alignItems: "flex-end" }]}>
                  <View style={{ flex: 0, width: 120 }}>
                    <Text style={styles.lcdPhysLeft}>SET</Text>
                    <Text style={styles.lcdPhysLeft}>HV</Text>
                  </View>
                  <View style={{ flexDirection: "row", justifyContent: "center", flex: 1 }}>
                    {draftHvDigits.map((d, i) => (
                      <View key={`hvcol-${i}`} style={{ alignItems: "center", width: 20, marginHorizontal: 1 }}>
                        <Text style={{ fontSize: 22, fontWeight: "900", color: "#0a2a6a", fontFamily: MONO, lineHeight: 24 }}>
                          {i === hvCursorPos ? "^" : " "}
                        </Text>
                        <Text style={{ fontSize: 28, fontWeight: "900", color: LCD_TEXT, fontFamily: MONO, lineHeight: 32 }}>
                          {d}
                        </Text>
                      </View>
                    ))}
                  </View>
                  <View style={{ width: 40 }} />
                </View>
              </View>
            )}

            {/* ══ SAVE? ══ */}
            {!isBooting && flashMessage === '' && !isBleMenuOpen && progSub === PROG_SAVE_CONFIRM && (
              <View style={styles.lcdOverlay}>
                <Text style={[styles.lcdPhysLeft, { fontSize: 34, letterSpacing: 4, textAlign: 'center', width: '100%', marginVertical: 10 }]}>Save?</Text>
              </View>
            )}

            {/* ══ OK ══ */}
            {!isBooting && flashMessage === '' && !isBleMenuOpen && progSub === PROG_SHOW_OK && (
              <View style={styles.lcdOverlay}>
                <Text style={[styles.lcdOverlayTitle, { fontSize: 52, letterSpacing: 8 }]}>OK</Text>
                <Text style={styles.lcdOverlaySub}>Settings saved!</Text>
              </View>
            )}



            {/* ══ DHV_ADJUST ══ */}
            {!isBooting && flashMessage === '' && !isBleMenuOpen && progSub === PROG_DHV_ADJUST && (
              <View style={styles.lcdOverlay}>
                <View style={styles.lcdPhysRow}>
                  <Text style={styles.lcdPhysLeft}>STEP  </Text>
                  <Text style={styles.lcdPhysRight}>HV     </Text>
                </View>
                <View style={styles.lcdPhysRow}>
                  <Text style={styles.lcdPhysLeft}>{`+${draftDHv} V`}</Text>
                  <Text style={styles.lcdPhysRight}>{formatHV4(hv)}   </Text>
                </View>
              </View>
            )}

            {/* ══ ACQ_SELECT ══ */}
            {!isBooting && flashMessage === '' && !isBleMenuOpen && progSub === PROG_ACQ_SELECT && (
              <View style={styles.lcdOverlay}>
                <View style={styles.lcdPhysRow}>
                  <Text style={styles.lcdPhysLeft}>ACQ MODE</Text>
                  <Text style={styles.lcdPhysRight}>HV     </Text>
                </View>
                <View style={styles.lcdPhysRow}>
                  <Text style={styles.lcdPhysLeft}>{ACQ_LABELS[displayAcqMode]}</Text>
                  <Text style={styles.lcdPhysRight}>{formatHV4(hv)}   </Text>
                </View>
              </View>
            )}

            {/* ══ TIME_ADJUST — column-per-digit (cursor always aligned) ══ */}
            {!isBooting && flashMessage === '' && !isBleMenuOpen && progSub === PROG_TIME_ADJUST && (
              <View style={styles.lcdOverlay}>
                <View style={{ flexDirection: 'row', alignItems: 'center', width: '100%', paddingHorizontal: 14 }}>
                  {/* Left label */}
                  <View style={{ width: 100 }}>
                    <Text style={[styles.lcdPhysLeft, { fontSize: 20, lineHeight: 24, flex: 0 }]} numberOfLines={1}>PRESET</Text>
                    <Text style={[styles.lcdPhysLeft, { fontSize: 20, lineHeight: 24, flex: 0 }]} numberOfLines={1}>TIME</Text>
                  </View>
                  {/* Digit columns — cursor ^ sits directly above its digit in same View */}
                  <View style={{ flex: 1, flexDirection: 'row', justifyContent: 'center' }}>
                    {draftDigits.map((d, i) => (
                      <View key={`dcol-${i}`} style={{ alignItems: 'center', width: 20, marginHorizontal: 1 }}>
                        {i === cursorPos
                          ? <Text style={{ fontSize: 16, fontWeight: '900', fontFamily: MONO, lineHeight: 18, color: '#0a2a6a' }}>^</Text>
                          : <View style={{ height: 18 }} />}
                        <Text style={{
                          fontSize: 30, fontWeight: '900', fontFamily: MONO,
                          color: i === cursorPos ? '#0a2a6a' : LCD_TEXT, lineHeight: 36
                        }}>{d}</Text>
                      </View>
                    ))}
                  </View>
                  {/* Right HV */}
                  <View style={{ width: 72, alignItems: 'flex-end' }}>
                    <Text style={{ fontFamily: MONO, fontSize: 20, color: LCD_TEXT, fontWeight: '900', lineHeight: 24 }}>HV</Text>
                    <Text style={{ fontFamily: MONO, fontSize: 20, color: LCD_TEXT, fontWeight: '900', lineHeight: 24 }}>{formatHV4(hv)}</Text>
                  </View>
                </View>
              </View>
            )}

            {/* ══ Main 2-line LCD display (PROG_OFF / non-overlay states) ══ */}
            {!isBooting
              && flashMessage === ''
              && !isBleMenuOpen
              && !isDataSubMode
              && progSub !== PROG_SAVE_CONFIRM
              && progSub !== PROG_SHOW_OK
              && progSub !== PROG_DHV_ADJUST
              && progSub !== PROG_ACQ_SELECT
              && progSub !== PROG_SET_HV
              && progSub !== PROG_TIME_ADJUST && (
                <View style={styles.lcdMainContent}>
                  {/* LINE 1: ET+PT (running) or SN+PT (idle) */}
                  {isRunning && (acqMode === 'CPS' || acqMode === 'CPM') ? (
                    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', width: '100%', paddingLeft: 63, paddingRight: 81 }}>
                      <Text style={styles.lcdLine}>{acqMode}</Text>
                      <Text style={styles.lcdLine}>{blinkOn ? 'A' : ' '}</Text>
                    </View>
                  ) : (
                    <Text style={styles.lcdLine} numberOfLines={1}>
                      {isRunning
                        ? `   ET${formatPRTime(elapsedTime)}       PT${formatPRTime(presetTime)}${blinkOn ? ' A' : '  '}`
                        : `   SN${snStr}       PT${ptStr}`}
                    </Text>
                  )}
                  {/* LINE 2: HV + COUNT */}
                  <Text style={styles.lcdLine} numberOfLines={1}>
                   {`   HV${formatHV4(hv)}       ${formatCounts(displayResult)}`}
                  </Text>
                  {/* Sub-info line: mode */}
                  <View style={styles.lcdSubRow}>
                    <Text style={styles.lcdSubText}>{ACQ_LABELS[acqMode]}</Text>
                  </View>
                </View>
              )}

          </View>
        </View>

        {/* ── Button Panel (dark blue panel matching physical device) ─────── */}
        <View style={styles.buttonPanelWrapper}>
          <View style={styles.buttonGrid}>

            {/* Row 1: STORE | ▲ | START */}
            <View style={styles.buttonRow}>
              <TouchableOpacity style={styles.btn} onPress={handleSTORE} activeOpacity={0.75}>
                <Text style={styles.btnText}>STORE</Text>
              </TouchableOpacity>

              <TouchableOpacity style={styles.btn} onPress={handleUp} activeOpacity={0.75}>
                <Text style={styles.arrowChar}>▲</Text>
              </TouchableOpacity>

              <TouchableOpacity style={styles.btn} onPress={handleSRT} disabled={isRunning} activeOpacity={0.75}>
                <Text style={styles.btnText}>START</Text>
              </TouchableOpacity>
            </View>

            {/* Row 2: PROG | ▼ | STOP */}
            <View style={styles.buttonRow}>
              <TouchableOpacity
                style={[styles.btn, isProgEditMode && styles.btnProgActive]}
                onPress={handlePROG}
                activeOpacity={0.75}
              >
                <Text style={[styles.btnText, isProgOn && styles.btnTextProg]}>PROG</Text>
              </TouchableOpacity>

              <TouchableOpacity style={styles.btn} onPress={handleDown} activeOpacity={0.75}>
                <Text style={styles.arrowChar}>▼</Text>
              </TouchableOpacity>

              <TouchableOpacity style={styles.btn} onPress={handleSTP} activeOpacity={0.75}>
                <Text style={styles.btnText}>STOP</Text>
              </TouchableOpacity>
            </View>

          </View>
        </View>


        {/* ── Bottom bar ────────────────────────────────────────────────── */}
        <View style={styles.bottomBar}>
          <Image
            source={require('./NSPL-LOGO.jpg.jpeg')}
            style={styles.brandLogo}
            resizeMode="contain"
          />
          <Text style={styles.hintText}>NUCLEONIX</Text>
          <Text style={styles.modelText}>GCS602T</Text>
        </View>

      </View>

      {/* ── Save Data Modal ──────────────────────────────────────────────── */}
      <Modal
        visible={exportModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => { setExportModalVisible(false); exportPendingRef.current = null; }}
      >
        <View style={styles.exportModalOverlay}>
          <View style={styles.exportModalCard}>
            <Text style={styles.exportModalTitle}>Save Data File</Text>
            <Text style={styles.exportModalSub}>Enter filename in format  XXXX.XXXXX</Text>
            <TextInput
              style={styles.exportModalInput}
              value={exportFileName}
              onChangeText={(t) => {
                const filtered = t.replace(/[^A-Za-z0-9.]/g, '').slice(0, 10);
                setExportFileName(filtered);
              }}
              autoFocus
              selectTextOnFocus
              maxLength={10}
              placeholder="GM01.00001"
              placeholderTextColor="#6a7880"
              keyboardType="default"
            />
            <Text style={styles.exportModalHint}>Format: XXXX.XXXXX (e.g. GM01.00001)</Text>
            <View style={styles.exportModalBtns}>
              <TouchableOpacity
                style={[styles.exportModalBtn, styles.exportModalBtnCancel]}
                onPress={() => { setExportModalVisible(false); exportPendingRef.current = null; }}
              >
                <Text style={styles.exportModalBtnText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.exportModalBtn, styles.exportModalBtnConfirm]}
                onPress={doExport}
              >
                <Text style={[styles.exportModalBtnText, { color: '#fff' }]}>Save</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* ── Recall Search Modal ──────────────────────────────────────────── */}
      <Modal
        visible={recallSearchModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setRecallSearchModalVisible(false)}
      >
        <View style={styles.exportModalOverlay}>
          <View style={styles.exportModalCard}>
            <Text style={styles.exportModalTitle}>Recall Saved File</Text>
            <Text style={styles.exportModalSub}>Enter filename to search  (e.g. GM01.00001)</Text>
            <TextInput
              style={styles.exportModalInput}
              value={recallSearchInput}
              onChangeText={(t) => {
                const filtered = t.replace(/[^A-Za-z0-9.]/g, '').slice(0, 10);
                setRecallSearchInput(filtered);
              }}
              autoFocus
              selectTextOnFocus
              maxLength={10}
              placeholder="GM01.00001"
              placeholderTextColor="#6a7880"
              keyboardType="default"
            />
            <View style={styles.exportModalBtns}>
              <TouchableOpacity
                style={[styles.exportModalBtn, styles.exportModalBtnCancel]}
                onPress={() => setRecallSearchModalVisible(false)}
              >
                <Text style={styles.exportModalBtnText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.exportModalBtn, styles.exportModalBtnConfirm]}
                onPress={() => handleRecallSearch()}
              >
                <Text style={[styles.exportModalBtnText, { color: '#fff' }]}>Search</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* ── FILE NOT FOUND Dialog Modal ─────────────────────────────────── */}
      <Modal
        visible={fileNotFoundModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setFileNotFoundModalVisible(false)}
      >
        <View style={styles.exportModalOverlay}>
          <View style={[styles.exportModalCard, { alignItems: 'center', paddingVertical: 28 }]}>
            <Text style={{ fontSize: 24, fontWeight: '900', color: '#ff6b6b', fontFamily: MONO, letterSpacing: 2, marginBottom: 16 }}>
              FILE NOT FOUND
            </Text>
            <Text style={{ fontSize: 20, fontWeight: '900', color: '#c8e8ff', fontFamily: MONO, letterSpacing: 1, marginBottom: 24 }}>
              {fileNotFoundName}
            </Text>
            <TouchableOpacity
              style={[styles.exportModalBtn, styles.exportModalBtnConfirm, { paddingHorizontal: 36 }]}
              onPress={() => setFileNotFoundModalVisible(false)}
            >
              <Text style={[styles.exportModalBtnText, { color: '#fff' }]}>OK</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* ── RECALL TABLE Modal (Fixed Frame & Internal Scrolling) ──────── */}
      <Modal
        visible={recallTableModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setRecallTableModalVisible(false)}
      >
        <View style={styles.exportModalOverlay}>
          <View style={styles.recallTableCard}>
            {/* Table Card Header */}
            <View style={styles.recallTableHeaderRow}>
              <View>
                <Text style={styles.recallTableMainTitle}>RECALL DATA</Text>
                <Text style={styles.recallTableSubTitle}>File: {recallTableFileName}</Text>
              </View>
              <TouchableOpacity
                onPress={() => setRecallTableModalVisible(false)}
                style={styles.recallTableCloseBtn}
              >
                <Text style={styles.recallTableCloseBtnText}>✕ CLOSE</Text>
              </TouchableOpacity>
            </View>

            {/* Table Frame (Fixed Width & Fixed Height) */}
            <View style={styles.recallTableFrame}>
              {/* Fixed Header Row (Pinning S.No, HV, Time, Count) */}
              <View style={styles.recallGridHeader}>
                <Text style={[styles.recallGridHdrCell, { flex: 1.2 }]}>S.No</Text>
                <Text style={[styles.recallGridHdrCell, { flex: 1.2 }]}>HV</Text>
                <Text style={[styles.recallGridHdrCell, { flex: 1.2 }]}>Time</Text>
                <Text style={[styles.recallGridHdrCell, { flex: 1.4 }]}>Count</Text>
              </View>

              {/* Data Rows Area (Internal Vertical Scrolling Only) */}
              <ScrollView
                style={styles.recallGridScrollView}
                contentContainerStyle={{ flexGrow: 1 }}
                showsVerticalScrollIndicator={true}
                nestedScrollEnabled={true}
              >
                {recallTableData.map((row, index) => (
                  <View
                    key={`recall-row-${index}`}
                    style={[
                      styles.recallGridDataRow,
                      index % 2 === 1 && { backgroundColor: '#16283a' },
                    ]}
                  >
                    <Text style={[styles.recallGridCell, { flex: 1.2 }]}>{row.serialNo}</Text>
                    <Text style={[styles.recallGridCell, { flex: 1.2 }]}>{row.hv}</Text>
                    <Text style={[styles.recallGridCell, { flex: 1.2 }]}>{row.time}</Text>
                    <Text style={[styles.recallGridCell, { flex: 1.4 }]}>{row.count}</Text>
                  </View>
                ))}
              </ScrollView>
            </View>
          </View>
        </View>
      </Modal>

    </SafeAreaView>
  );
}

// ─── Design Tokens ────────────────────────────────────────────────────────────
// Physical device color palette
const DEVICE_BG = '#7898b0';   // light steel-blue body (like the aluminum casing)
const FACE_PANEL = '#6a8298';   // slightly darker face plate
const LABEL_TEXT = '#0a1825';   // dark text on light panel background
const HINT_TEXT = '#2a4050';   // medium dark for hint text

// LCD — bright positive display (yellow-green backlit, dark characters)
const LCD_OUTER = '#2a2a10';   // dark LCD frame border
const LCD_BG = '#c8d400';   // bright yellow-green LCD background
const LCD_TEXT = '#1a1a00';   // very dark yellow-tint text
const LCD_LABEL = '#3a3a10';   // slightly lighter label text

// Button panel (dark navy blue matching physical device button section)
const BTN_PANEL = '#3b7782';   // dark teal face panel
const BTN_BG = '#162848';   // button background
const BTN_BORDER = '#e0f0ff';   // button border directly around button
const BTN_TEXT = '#e0f0ff';   // near-white button text

const PROG_COLOR = '#60a5fa';   // PROG mode highlight (blue)
const MONO = 'monospace';

// ─── Styles ──────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({

  safeArea: {
    flex: 1,
    backgroundColor: DEVICE_BG,
    alignItems: "center",
    justifyContent: "center",
    padding: 24, // Space from edges of the screen
  },

  outerPanel: {
    width: "100%",
    flex: 1,
    backgroundColor: FACE_PANEL,
    paddingVertical: 14,
    paddingHorizontal: 22,
    justifyContent: "space-between",
    alignItems: "center",
    borderWidth: 8,
    borderColor: "#111", // Black bolded borders
  },

  // ── Title ─────────────────────────────────────────────────────────────────
  deviceTitle: {
    fontSize: 40,
    fontWeight: '700',
    color: LABEL_TEXT,
    letterSpacing: 3,
    textAlign: 'center',
    fontFamily: MONO,
    marginBottom: 6,
  },

  // ── Info row (small chips) ────────────────────────────────────────────────
  infoRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 8,
    marginBottom: 10,
  },
  infoChip: {
    fontSize: 12,
    color: '#2a4050',
    fontFamily: MONO,
    borderWidth: 1,
    borderColor: '#4a6888',
    borderRadius: 3,
    paddingHorizontal: 8,
    paddingVertical: 3,
    backgroundColor: '#5a7890',
  },
  infoChipActive: { backgroundColor: '#1a4060', borderColor: '#7ab8e8', color: '#c8e8ff' },
  infoChipRun: { backgroundColor: '#1a4020', borderColor: '#3a8040', color: '#c8ffc8' },
  infoChipProg: { backgroundColor: '#1a2a5a', borderColor: PROG_COLOR, color: '#a0c8ff' },

  // ── LCD Outer (bezel / frame) ─────────────────────────────────────────────
  lcdOuter: {
    width: "50%",
    alignSelf: 'center',
    borderWidth: 4,
    borderColor: LCD_OUTER,
    borderRadius: 4,
    marginBottom: 12,
  },

  lcdScreen: {
    backgroundColor: LCD_BG,
    height: 145,
    paddingVertical: 10,
    paddingHorizontal: 18,
    justifyContent: 'center',
    overflow: 'hidden',
  },

  // ── Main 2-line LCD content ───────────────────────────────────────────────
  lcdMainContent: {
    justifyContent: 'center',
  },
  lcdLine: {
    fontSize: 32,
    fontWeight: '700',
    color: LCD_TEXT,
    fontFamily: MONO,
    letterSpacing: 2,
    lineHeight: 42,
  },
  lcdSubRow: {
    flexDirection: 'row',
    marginTop: 4,
  },
  lcdSubText: {
    fontSize: 14,
    color: LCD_LABEL,
    fontFamily: MONO,
    fontWeight: '600',
    letterSpacing: 0.5,
  },

  // ── LCD Overlays (shown during PROG modes) ────────────────────────────────
  lcdOverlay: {
    alignItems: 'center',
    justifyContent: 'center',
    height: '100%',
    paddingVertical: 10,
    overflow: 'hidden',
  },

  // ── Physical 2-line LCD row layout (matches GCS602T display exactly) ────
  // Line 1: LABEL (left)          HV (right)
  // Line 2: VALUE (left)        XXXX (right)
  lcdPhysRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-end',
    width: '100%',
    paddingHorizontal: 14,
    paddingVertical: 2,
  },
  lcdPhysLeft: {
    fontSize: 26,
    fontWeight: '900',
    color: LCD_TEXT,
    fontFamily: MONO,
    letterSpacing: 2,
    flex: 1,
  },
  lcdPhysRight: {
    fontSize: 26,
    fontWeight: '900',
    color: LCD_TEXT,
    fontFamily: MONO,
    letterSpacing: 2,
    textAlign: 'right',
  },

  lcdBootText: {
    fontSize: 30,
    fontWeight: '900',
    color: LCD_TEXT,
    fontFamily: MONO,
    letterSpacing: 2,
    textAlign: 'center',
  },
  lcdFlashText: {
    fontSize: 28,
    fontWeight: '900',
    color: LCD_TEXT,
    fontFamily: MONO,
    letterSpacing: 2,
    textAlign: 'center',
  },
  lcdOverlayTitle: {
    fontSize: 26,
    fontWeight: '900',
    color: '#3a2000',    // dark amber on bright LCD
    fontFamily: MONO,
    letterSpacing: 4,
    marginBottom: 4,
  },
  lcdOverlayValue: {
    fontSize: 36,
    fontWeight: '900',
    color: LCD_TEXT,
    fontFamily: MONO,
    letterSpacing: 3,
    marginVertical: 4,
  },
  lcdOverlaySub: {
    fontSize: 16,
    color: LCD_LABEL,
    fontFamily: MONO,
    marginTop: 3,
    textAlign: 'center',
  },

  // ── Digit editor (TIME_ADJUST) ────────────────────────────────────────────
  digitRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    marginTop: 6,
  },
  digitCell: { alignItems: 'center', width: 46 },
  digitCursor: { fontSize: 18, fontWeight: '900', height: 22, lineHeight: 22 },
  digitCursorActive: { color: '#0a2a60' },
  digitCursorHidden: { color: 'transparent' },
  digitChar: {
    fontSize: 46,
    fontWeight: '900',
    color: LCD_TEXT,
    fontFamily: MONO,
  },
  digitCharActive: { color: '#0a2a6a' },
  digitUnit: {
    fontSize: 24,
    color: LCD_LABEL,
    fontFamily: MONO,
    marginBottom: 6,
    marginLeft: 6,
  },

  // ── LCD action buttons ────────────────────────────────────────────────────
  lcdExportBtn: {
    marginTop: 10,
    backgroundColor: '#3a2060',
    paddingVertical: 8,
    paddingHorizontal: 20,
    borderRadius: 6,
  },
  lcdExportBtnText: { color: '#fff', fontSize: 16, fontWeight: '700' },

  // Arrow-key confirmation box (replaces old "ERASE MEMORY" button)
  eraseConfirmBox: {
    marginVertical: 14,
    borderWidth: 2.5,
    borderColor: '#6a3a00',
    borderRadius: 6,
    paddingVertical: 10,
    paddingHorizontal: 28,
    backgroundColor: '#a8ae00',   // slightly darker than LCD to make it readable
    alignItems: 'center',
  },
  eraseConfirmArrow: {
    fontSize: 36,
    fontWeight: '900',
    color: '#1a1a00',
    fontFamily: MONO,
    letterSpacing: 18,
  },
  eraseConfirmLabel: {
    fontSize: 14,
    fontWeight: '800',
    color: '#3a2000',
    fontFamily: MONO,
    letterSpacing: 1.5,
    marginTop: 4,
  },


  // ── Recall table ──────────────────────────────────────────────────────────
  iterTable: {
    width: 280,
    marginTop: 8,
    backgroundColor: '#a0b000',
    borderWidth: 1,
    borderColor: LCD_OUTER,
  },
  iterTableHead: {
    flexDirection: 'row',
    backgroundColor: '#6a7800',
    paddingVertical: 5,
    paddingHorizontal: 10,
  },
  iterTableHdr: {
    flex: 1,
    fontSize: 14,
    fontWeight: '700',
    color: '#e8f000',
    textAlign: 'center',
    fontFamily: MONO,
  },
  iterTableRow: {
    flexDirection: 'row',
    paddingVertical: 5,
    paddingHorizontal: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#8a9a00',
  },
  iterTableCell: {
    flex: 1,
    fontSize: 16,
    color: LCD_TEXT,
    textAlign: 'center',
    fontFamily: MONO,
  },

  // ── Info row tags ──────────────────────────────────────────────────────────
  infoRow: {
    flexDirection: 'row',
    alignSelf: 'center',
    gap: 8,
    marginBottom: 6,
    flexWrap: 'wrap',
    justifyContent: 'center',
  },
  infoChip: {
    backgroundColor: '#7ea4ba',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 4,
    color: '#0d1a33',
    fontFamily: MONO,
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 0.5,
    borderWidth: 1,
    borderColor: '#60869a',
  },
  infoChipRun: {
    backgroundColor: '#fdba74',
    borderColor: '#fb923c',
    color: '#7c2d12',
  },
  infoChipProg: {
    backgroundColor: '#60a5fa',
    borderColor: '#3b82f6',
    color: '#fff',
  },

  // ── BLE Connection Indicator (Flavored pill) ──────────────────────────────
  bleRegionOuter: {
    alignSelf: 'center',
    marginBottom: 12,
  },
  bleRegion: {
    backgroundColor: '#1a2430',      // dark instrument-chassis recess
    paddingHorizontal: 22,
    paddingVertical: 7,
    borderRadius: 20,               // pill shape
    borderWidth: 1.5,
    borderColor: '#2d3f50',
    alignItems: 'center',
    minWidth: 200,
    shadowColor: '#000',
    shadowOpacity: 0.5,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  },
  bleRegionConnected: {
    backgroundColor: '#1b7a2f',      // solid green when connected
    borderColor: '#11561f',
    shadowColor: '#4ade80',
    shadowRadius: 10,
    shadowOpacity: 0.9,
    elevation: 6,
  },
  bleRegionTouch: {
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  bleRegionText: {
    fontFamily: MONO,
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: 1.5,
    color: '#4a6a5a',               // muted green when idle/not connected
    textAlign: 'center',
  },
  bleRegionTextAction: {
    fontFamily: MONO,
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 1.5,
    color: '#c8f7d0',               // pale green when ready to scan
    textAlign: 'center',
  },
  bleRegionTextHighlight: {
    fontFamily: MONO,
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 2,
    color: '#4ade80',               // bright neon green when actively scanning
    textAlign: 'center',
  },

  // ── BLE Device list rows (inside LCD) ─────────────────────────────────────
  bleDeviceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
    paddingBottom: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#9aab00',
  },
  bleConnectBtn: {
    backgroundColor: '#15223a',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 5,
    borderWidth: 1.5,
    borderColor: '#dce8ff',
    marginLeft: 10,
    shadowColor: '#000',
    shadowOpacity: 0.5,
    shadowRadius: 2,
    shadowOffset: { width: 0, height: 1 },
    elevation: 3,
  },
  bleConnectBtnText: {
    color: '#dce8ff',
    fontFamily: MONO,
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 1,
  },

  // ── Button Panel Wrapper (matches dark teal plate from physical panel) ───
  buttonPanelWrapper: {
    alignSelf: 'center',
    backgroundColor: BTN_PANEL,
    borderRadius: 4,
    borderWidth: 4,
    borderColor: '#181e26',
    padding: 16,
    marginBottom: 8,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.4,
    shadowRadius: 6,
    elevation: 6,
  },

  buttonGrid: {
    gap: 16,
  },

  buttonRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 16,
  },

  // Big square buttons
  btn: {
    width: 90,
    height: 90,
    backgroundColor: BTN_BG,
    borderWidth: 2,
    borderColor: BTN_BORDER,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.3,
    shadowRadius: 2,
    elevation: 4,
  },

  btnText: {
    fontSize: 20,
    fontWeight: '900',
    color: BTN_TEXT,
    letterSpacing: 1,
  },

  arrowChar: {
    fontSize: 50,
    color: BTN_TEXT,
    fontWeight: '900',
    marginTop: -8,
  },

  btnProgActive: {
    backgroundColor: '#1a2a5a',
    borderColor: PROG_COLOR,
  },
  btnTextProg: { color: PROG_COLOR },

  // ── HV Setting Panel ──────────────────────────────────────────────────────
  hvPanel: {
    width: '100%',
    backgroundColor: '#507090',   // matches the device body area
    borderWidth: 1.5,
    borderColor: '#3a5570',
    borderRadius: 6,
    paddingVertical: 8,
    paddingHorizontal: 16,
    marginBottom: 8,
    alignItems: 'center',
  },
  hvTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: '#dce8ff',
    letterSpacing: 2.5,
    marginBottom: 6,
  },
  hvRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    marginBottom: 6,
  },
  hvBtn: {
    width: 74,
    height: 52,
    backgroundColor: BTN_BG,
    borderWidth: 2,
    borderColor: BTN_BORDER,
    borderRadius: 5,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 3,
  },
  hvBtnDisabled: { opacity: 0.35 },
  hvBtnArrow: { fontSize: 22, color: BTN_TEXT, fontWeight: '900' },
  hvBtnStep: { fontSize: 10, color: '#7ab8e8', fontWeight: '700', marginTop: 2 },

  hvDisplay: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: LCD_BG,
    borderWidth: 3,
    borderColor: LCD_OUTER,
    borderRadius: 3,
    paddingVertical: 6,
    paddingHorizontal: 10,
    gap: 4,
    shadowColor: '#c8d400',
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.4,
    shadowRadius: 6,
    elevation: 4,
  },
  hvDisplayLabel: { fontSize: 14, color: LCD_LABEL, fontFamily: MONO, fontWeight: '700' },
  hvDisplayValue: {
    fontSize: 30,
    fontWeight: '900',
    color: LCD_TEXT,
    fontFamily: MONO,
    letterSpacing: 3,
  },
  hvDisplayUnit: { fontSize: 16, color: LCD_LABEL, fontFamily: MONO },

  hvStepRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  hvStepLabel: { fontSize: 11, color: '#dce8ff', fontWeight: '700', letterSpacing: 0.5 },
  hvStepBtn: {
    paddingVertical: 4,
    paddingHorizontal: 14,
    borderWidth: 1.5,
    borderColor: '#3a5570',
    borderRadius: 4,
    backgroundColor: BTN_BG,
  },
  hvStepBtnActive: { backgroundColor: '#1a3a6a', borderColor: PROG_COLOR },
  hvStepTxt: { fontSize: 13, fontWeight: '700', color: '#7ab8e8' },
  hvStepTxtActive: { color: PROG_COLOR },

  // ── Bottom bar ────────────────────────────────────────────────────────────
  bottomBar: {
    width: '100%',
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 4,
  },
  brandLogo: {
    width: 48,
    height: 48,
    borderRadius: 6,
  },
  brandText: {
    fontSize: 13,
    fontWeight: '800',
    color: LABEL_TEXT,
    letterSpacing: 1,
    fontFamily: MONO,
  },
  hintText: {
    flex: 1,
    fontSize: 20,
    color: LABEL_TEXT,
    textAlign: 'left',
    fontFamily: MONO,
    fontWeight: '700',
    letterSpacing: 0.5,
    marginHorizontal: 8,
  },
  modelText: {
    fontSize: 24,
    fontWeight: '700',
    color: LABEL_TEXT,
    fontFamily: MONO,
    letterSpacing: 0.5,
  },

  // ── Export Rename Modal ───────────────────────────────────────────────────
  exportModalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.65)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  exportModalCard: {
    backgroundColor: '#1a2e42',
    borderRadius: 12,
    padding: 24,
    width: '100%',
    maxWidth: 420,
    borderWidth: 2,
    borderColor: '#3a6888',
    elevation: 20,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.5,
    shadowRadius: 12,
  },
  exportModalTitle: {
    fontSize: 20,
    fontWeight: '900',
    color: '#c8e8ff',
    fontFamily: MONO,
    letterSpacing: 1,
    marginBottom: 6,
  },
  exportModalSub: {
    fontSize: 13,
    color: '#7aaccc',
    fontFamily: MONO,
    marginBottom: 12,
  },
  exportModalInput: {
    backgroundColor: '#0d1e2e',
    borderWidth: 1.5,
    borderColor: '#3a8aaa',
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
    color: '#c8e8ff',
    fontFamily: MONO,
    letterSpacing: 0.5,
    marginBottom: 6,
  },
  exportModalHint: {
    fontSize: 11,
    color: '#4a7a9a',
    fontFamily: MONO,
    marginBottom: 20,
  },
  exportModalBtns: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
  },
  exportModalBtn: {
    paddingVertical: 10,
    paddingHorizontal: 22,
    borderRadius: 6,
    borderWidth: 1.5,
    alignItems: 'center',
  },
  exportModalBtnCancel: {
    borderColor: '#4a6888',
    backgroundColor: 'transparent',
  },
  exportModalBtnConfirm: {
    borderColor: '#2a8aaa',
    backgroundColor: '#1a5a7a',
  },
  exportModalBtnText: {
    fontSize: 15,
    fontWeight: '700',
    color: '#7aaccc',
    fontFamily: MONO,
    letterSpacing: 0.5,
  },

  // ── Recall Scrollable Table Styles ─────────────────────────────────────────
  recallTableCard: {
    backgroundColor: '#101d2c',
    borderRadius: 10,
    padding: 18,
    width: '92%',
    maxWidth: 520,
    borderWidth: 2,
    borderColor: '#3a6888',
    elevation: 20,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.5,
    shadowRadius: 12,
  },
  recallTableHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
    borderBottomWidth: 1.5,
    borderBottomColor: '#2d4a66',
    paddingBottom: 8,
  },
  recallTableMainTitle: {
    fontSize: 20,
    fontWeight: '900',
    color: '#c8e8ff',
    fontFamily: MONO,
    letterSpacing: 1.5,
  },
  recallTableSubTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#7aaccc',
    fontFamily: MONO,
    marginTop: 2,
  },
  recallTableCloseBtn: {
    backgroundColor: '#2a4058',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: '#4a6a88',
  },
  recallTableCloseBtnText: {
    color: '#c8e8ff',
    fontFamily: MONO,
    fontSize: 12,
    fontWeight: '900',
  },
  recallTableFrame: {
    width: '100%',
    height: 260, // Fixed height for table frame
    borderWidth: 1.5,
    borderColor: '#3a5878',
    borderRadius: 6,
    overflow: 'hidden',
    backgroundColor: '#0a1420',
  },
  recallGridHeader: {
    flexDirection: 'row',
    backgroundColor: '#1b3248',
    paddingVertical: 8,
    paddingHorizontal: 6,
    borderBottomWidth: 2,
    borderBottomColor: '#3a5878',
  },
  recallGridHdrCell: {
    fontSize: 13,
    fontWeight: '900',
    color: '#7ab8e8',
    fontFamily: MONO,
    textAlign: 'center',
    letterSpacing: 0.5,
  },
  recallGridScrollView: {
    flex: 1,
  },
  recallGridDataRow: {
    flexDirection: 'row',
    paddingVertical: 8,
    paddingHorizontal: 6,
    borderBottomWidth: 1,
    borderBottomColor: '#1a2e42',
    alignItems: 'center',
  },
  recallGridCell: {
    fontSize: 14,
    fontWeight: '700',
    color: '#dce8ff',
    fontFamily: MONO,
    textAlign: 'center',
  },
});



