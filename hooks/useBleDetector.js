/**
 * useBleDetector.js
 * ─────────────────────────────────────────────────────────────────
 * BLE hook for Nordic nRF52810-based Scintillation Detector.
 *
 * Scan strategy:
 *   - No UUID filter → discovers ALL nearby BLE devices
 *   - All named devices appear in foundDevices for manual selection
 *
 * Nordic UART Service UUIDs (nRF52810 default firmware):
 *   Service  : 6E400001-B5A3-F393-E0A9-E50E24DCCA9E
 *   TX char  : 6E400002-B5A3-F393-E0A9-E50E24DCCA9E  (phone → device)
 *   RX char  : 6E400003-B5A3-F393-E0A9-E50E24DCCA9E  (device → phone, monitored)
 *
 * ── Wire protocol (actual device output) ──────────────────────────
 *
 *  The firmware transmits one frame per second:
 *
 *    "Counts,<n>,CurHV,<kV>!\r\n"
 *
 *  e.g.  "Counts,23,CurHV,0.401!\r\n"
 *
 *  Only the radiation count (n) is extracted; the HV field is discarded.
 *  '!' is the true frame terminator; '\r\n' is an optional inter-frame
 *  separator that may arrive split across BLE MTU packets.
 *
 *  BLE MTU batching may cause multiple frames to arrive in a single
 *  notification, or a frame may be split mid-transmission across packets.
 *
 *  Strategy (zero-delay, event-driven):
 *    1. Gate all incoming frames behind collectingRef — only frames that
 *       arrive AFTER startCollecting() (i.e. after SRTC is sent) are
 *       accepted.
 *    2. Every accepted frame is pushed individually into a FIFO display
 *       queue (displayQueueRef).
 *    3. _startDrain() is called SYNCHRONOUSLY from the notification callback
 *       — no requestAnimationFrame, no setInterval, no artificial delay.
 *       It dispatches each frame immediately via _drainNext().
 *    4. When a BLE MTU window batches multiple frames in one notification,
 *       _drainNext() releases them sequentially via setTimeout(0).  Each
 *       call is a separate event-loop task so React renders every frame
 *       individually — no values are ever skipped.
 *    5. The hardware firmware already enforces 1 Hz; the app never needs
 *       to meter or delay a frame artificially.
 * ─────────────────────────────────────────────────────────────────
 */

import { useEffect, useRef, useCallback, useReducer } from 'react';
import { Platform, PermissionsAndroid, Alert } from 'react-native';
import { BleManager, State as BleState } from 'react-native-ble-plx';
import { decode as decodeBase64, encode as encodeBase64 } from 'base-64';

// ── UUIDs ──────────────────────────────────────────────────────────
export const UART_SERVICE_UUID = '6E400001-B5A3-F393-E0A9-E50E24DCCA9E';
export const UART_TX_CHAR_UUID = '6E400002-B5A3-F393-E0A9-E50E24DCCA9E';
export const UART_RX_CHAR_UUID = '6E400003-B5A3-F393-E0A9-E50E24DCCA9E';

// ── Scan config ────────────────────────────────────────────────────
export const AUTO_CONNECT_KEYWORD = '52810';
export const SCAN_TIMEOUT_MS     = 20_000;   // 20 s discovery window
export const DEBOUNCE_MS         = 800;

// ── Status labels ──────────────────────────────────────────────────
export const BLE_STATUS = {
  IDLE        : 'IDLE',
  BLE_OFF     : 'BLUETOOTH_OFF',
  REQUESTING  : 'REQUESTING_PERMISSIONS',
  NO_PERM     : 'PERMISSION_DENIED',
  SCANNING    : 'SCANNING',
  NOT_FOUND   : 'DEVICE_NOT_FOUND',
  CONNECTING  : 'CONNECTING',
  DISCOVERING : 'DISCOVERING_SERVICES',
  CONNECTED   : 'CONNECTED',
  MONITORING  : 'MONITORING',
  DISCONNECTED: 'DISCONNECTED',
  ERROR       : 'ERROR',
};

// ── Reducer ────────────────────────────────────────────────────────
const initialState = {
  bleAdapterState: BleState.Unknown,
  status         : BLE_STATUS.IDLE,
  connectedDevice: null,
  liveCount      : null,
  liveCountToken : 0,
  errorMessage   : null,
  isScanning     : false,
  foundDevices   : [],
};

function reducer(state, action) {
  switch (action.type) {
    case 'BLE_STATE' : return { ...state, bleAdapterState: action.payload };
    case 'STATUS'    : return { ...state, status: action.payload, errorMessage: null };
    case 'ERROR'     : return { ...state, status: BLE_STATUS.ERROR, errorMessage: action.payload };
    case 'CONNECTED' : return { ...state, status: BLE_STATUS.CONNECTED, connectedDevice: action.payload, errorMessage: null };
    case 'MONITORING': return { ...state, status: BLE_STATUS.MONITORING };
    case 'LIVE_COUNT': return {
      ...state,
      liveCount     : action.payload.count,
      liveCountToken: (state.liveCountToken ?? 0) + 1,
    };
    case 'SCANNING': return {
      ...state,
      isScanning  : action.payload,
      status      : action.payload ? BLE_STATUS.SCANNING : state.status,
      foundDevices: action.payload ? [] : state.foundDevices,
    };
    case 'DEVICE_FOUND': {
      const exists = state.foundDevices.find(d => d.id === action.payload.id);
      if (exists) return state;
      return { ...state, foundDevices: [...state.foundDevices, action.payload] };
    }
    case 'DISCONNECTED': return { ...state, status: BLE_STATUS.DISCONNECTED, connectedDevice: null, isScanning: false };
    case 'RESET'       : return { ...initialState, bleAdapterState: state.bleAdapterState };
    default            : return state;
  }
}

// ── Helpers ────────────────────────────────────────────────────────
function decodeCharValue(base64Value) {
  if (!base64Value) return '';
  try {
    // react-native-ble-plx strips trailing '=' padding from characteristic
    // base64 values before passing them to JS.  Without correct padding the
    // base-64 polyfill (atob) silently drops the last 1–2 raw bytes of every
    // BLE notification.  Those dropped bytes are exactly the characters that
    // sit at a packet-boundary (',' or 's' in "Counts,N,CurHV,F!"), causing
    // the reassembled segment to fail the frame regex and be discarded.
    // Re-adding the padding here recovers those bytes.
    const rem = base64Value.length % 4;
    const padded = rem > 0 ? base64Value + '='.repeat(4 - rem) : base64Value;
    return decodeBase64(padded);
  } catch (e) {
    console.warn('[BLE] Base64 decode error:', e.message);
    return '';
  }
}

/**
 * createBleStreamBuffer()
 *
 * Factory that returns a stateful, regex-relaxed Stream Buffer / Accumulator object.
 * Designed to maximize data throughput by dropping unneeded High Voltage (CurHV)
 * metrics and isolating only the radiation count values.
 *
 * ── Why a factory and not a plain function? ──────────────────────────
 * Each call creates an isolated `_buf` closure so the buffer is never
 * shared between connection sessions. Calling `reset()` on disconnect
 * or before a new run guarantees a clean slate.
 *
 * ── Algorithm: Delimiter Tracking & Atomic Extraction (Strategy B) ───
 *  1. Append the incoming raw BLE chunk directly into the persistent buffer.
 *  2. Search for the next sequence terminator '!'. If not found, exit and
 *     retain the partial segment in the buffer.
 *  3. Once '!' is located, extract the frame substring from index 0 to the
 *     terminator index (inclusive).
 *  4. Slice out the processed frame from the buffer immediately to avoid lag.
 *  5. Strip leading \r\n from the remainder of the buffer.
 *  6. Parse the count value using a localized regex: `/Counts,?(\d+)/`
 *     The optional comma `?` handles split boundaries where a comma might
 *     be missing or combined across packet boundaries.
 *  7. If a valid count is found, push it to the results list.
 *  8. Repeat until no terminators remain.
 */
function createBleStreamBuffer() {
  let _buf = '';
  const MAX_BUF = 4096; // bytes; reset if exceeded (stream desync guard)

  /**
   * push(chunk) → [{ count: number }, ...]
   *
   * Appends a raw BLE chunk and returns every newly completed count.
   * Returns [] when no complete count is ready yet.
   */
  function push(chunk) {
    if (!chunk) return [];

    // ── 1. Acquire & Append ────────────────────────────────────────────────
    _buf += chunk;

    // ── Safety valve ──────────────────────────────────────────────────────
    if (_buf.length > MAX_BUF) {
      console.warn(
        '[BleStreamBuffer] Buffer overflow — resetting.',
        `Discarded ${_buf.length} bytes.`,
      );
      _buf = '';
      return [];
    }

    const frames = [];

    // ── 2. Scan & Iterate ──────────────────────────────────────────────────
    while (true) {
      const exclamationIdx = _buf.indexOf('!');
      if (exclamationIdx === -1) {
        break; // No complete frame yet; retain partial tail in the buffer
      }

      // ── 3. Atomic Extraction ─────────────────────────────────────────────
      const frame = _buf.substring(0, exclamationIdx + 1);
      
      // Advance buffer past the exclamation point immediately (emission)
      _buf = _buf.substring(exclamationIdx + 1).replace(/^[\r\n]+/, '');

      // Parse the count value using localized regex supporting optional comma
      const match = frame.match(/Counts,?(\d+)/);
      if (match) {
        const count = parseInt(match[1], 10);
        if (Number.isFinite(count)) {
          frames.push({ count });
        }
      }
    }

    return frames;
  }

  /** Discard all buffered state (call on disconnect or run start). */
  function reset() {
    _buf = '';
  }

  /** Expose current buffer length for diagnostics. */
  function byteLength() {
    return _buf.length;
  }

  return { push, reset, byteLength };
}

// ── Android permission helper ───────────────────────────────────────
async function requestAndroidPermissions() {
  if (Platform.OS !== 'android') return true;
  if (Platform.Version >= 31) {
    const results = await PermissionsAndroid.requestMultiple([
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_ADVERTISE,
      PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
    ]);
    return Object.values(results).every(r => r === PermissionsAndroid.RESULTS.GRANTED);
  }
  const result = await PermissionsAndroid.request(
    PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
    { title: 'Location Permission', message: 'Required for Bluetooth scanning.', buttonPositive: 'Allow' },
  );
  return result === PermissionsAndroid.RESULTS.GRANTED;
}

// ── Hook ───────────────────────────────────────────────────────────
export function useBleDetector({ onCountReceived } = {}) {
  const [state, dispatch] = useReducer(reducer, initialState);

  const managerRef       = useRef(null);
  const scanTimerRef     = useRef(null);
  const monitorSubRef    = useRef(null);
  const isScanningRef    = useRef(false);
  const isConnectingRef  = useRef(false);
  const writeSvcUUIDRef  = useRef(UART_SERVICE_UUID);
  const writeCharUUIDRef = useRef(UART_TX_CHAR_UUID);
  const retryCountRef    = useRef(0);

  // ── BLE Stream Buffer (accumulator / reassembly) ──────────────────
  // Stateful object that accumulates raw BLE chunks across notification
  // callbacks and emits only fully-terminated frames.  A new instance is
  // created once per hook mount; reset() is called on disconnect / run-start
  // to guarantee a clean slate between sessions.
  const bleStreamBufRef = useRef(createBleStreamBuffer());

  // ── Collection gate ───────────────────────────────────────────────
  // When false (default), ALL incoming frames are discarded.
  // Set to true by startCollecting() which is called right after SRTC is
  // confirmed sent.  This ensures that any frames the device emits while HV
  // is settling (between STHV and SRTC) are never stored or displayed.
  const collectingRef = useRef(false);

  const lastRunStartAtRef = useRef(0);

  // ── Display queue ─────────────────────────────────────────────────
  // Each element is a { count } frame representing exactly 1 second of
  // detector data.
  //
  // DRAIN STRATEGY — drift-free absolute-timestamp scheduler:
  //
  //   PROBLEM (fixed in earlier rounds):
  //     setInterval(1000ms) drifted 10–50ms/tick → 75–80s for 60 values.
  //     requestAnimationFrame added 200–500ms per batch on loaded Android JS.
  //
  //   PROBLEM (fixed now):
  //     setTimeout(0) dispatched all burst frames within a few ms → display
  //     jumped 0 → 3 with intermediate values invisible to the user.
  //
  //   SOLUTION:
  //     First frame in each batch is dispatched synchronously (zero initial lag).
  //     Subsequent burst frames are each scheduled at:
  //
  //       nextFrameTargetRef.current += 1000
  //       delay = max(0, nextFrameTargetRef.current - Date.now())
  //
  //     Using an ABSOLUTE target (not setTimeout(1000)) means drift is
  //     self-correcting: if a tick fires 20ms late, the next target is still
  //     "target+1000", not "now+1000", so error never accumulates.
  //
  //     Single 1Hz frames (normal case): delay ≈ 0 — no lag, no drift.
  //     Burst N frames: displayed at T, T+1s, T+2s … T+(N-1)s — smooth.
  const displayQueueRef    = useRef([]);
  const displayDrainRef    = useRef(null);  // setTimeout handle (null = idle)
  const nextFrameTargetRef = useRef(0);     // absolute ms wall-clock target for next frame

  // ── frameQueueRef ─────────────────────────────────────────────────
  // Secondary queue used by the App.js counting loop (flushFrames / popFrame).
  const frameQueueRef = useRef([]);

  // (RAF gate removed — _startDrain() is called directly from the
  //  notification callback and has its own re-entrancy guard.)

  // (HV stabilization and adaptive HV validation removed — the new firmware
  //  does not transmit voltage data.  The collection gate alone is sufficient
  //  to guard against pre-warm frames.)

  // ─────────────────────────────────────────────────────────────
  // BLE Manager lifecycle
  // ─────────────────────────────────────────────────────────────
  useEffect(() => {
    const manager = new BleManager();
    managerRef.current = manager;

    const stateSub = manager.onStateChange((bleState) => {
      console.log('[BLE] Adapter state →', bleState);
      dispatch({ type: 'BLE_STATE', payload: bleState });
      if (bleState === BleState.PoweredOff) {
        dispatch({ type: 'STATUS', payload: BLE_STATUS.BLE_OFF });
        Alert.alert('Bluetooth Off', 'Please enable Bluetooth to connect to the detector.');
      }
    }, true);

    return () => {
      stateSub.remove();
      _stopScan();
      _stopMonitor();
      manager.destroy();
    };
  }, []);

  // ─────────────────────────────────────────────────────────────
  // Internal helpers
  // ─────────────────────────────────────────────────────────────

  function _stopScan() {
    if (scanTimerRef.current) { clearTimeout(scanTimerRef.current); scanTimerRef.current = null; }
    isScanningRef.current = false;
    managerRef.current?.stopDeviceScan();
    dispatch({ type: 'SCANNING', payload: false });
  }

  function _stopMonitor() {
    monitorSubRef.current?.remove();
    monitorSubRef.current = null;
    _stopDrain();
  }

  /** Stop the drain chain and wipe both queues + the collecting gate. */
  function _stopDrain() {
    if (displayDrainRef.current !== null) {
      clearTimeout(displayDrainRef.current);
      displayDrainRef.current = null;
    }
    nextFrameTargetRef.current = 0;
    displayQueueRef.current = [];
    frameQueueRef.current   = [];
    collectingRef.current   = false;
    bleStreamBufRef.current.reset();
  }


  /**
   * _drainNext() / _startDrain()
   *
   * Drift-free absolute-timestamp display scheduler.
   * ──────────────────────────────────────────────────
   *
   * _startDrain() anchors nextFrameTargetRef to Date.now() and immediately
   * calls _drainNext() (no RAF, no timer — synchronous).
   *
   * _drainNext() dispatches the head of the display queue, then:
   *   • If the queue is now empty → chain idles (displayDrainRef = null).
   *   • If more frames remain (burst batch) → advance the absolute target
   *     by 1000ms and schedule the next _drainNext call at:
   *
   *       delay = max(0, nextFrameTarget - Date.now())
   *
   *     This gives smooth 1-per-second display updates for burst batches while
   *     being self-correcting: a 20ms-late tick shifts the NEXT target by 20ms,
   *     not the one after that.  Error never accumulates.
   *
   * Single 1Hz frames (normal case):
   *   delay is always ≈ 0 because nextFrameTarget ≈ Date.now() when called.
   *   No perceptible lag, no drift.
   *
   * Re-entrancy: displayDrainRef !== null prevents double-scheduling.
   * New frames pushed by a later notification are picked up automatically
   * when the active chain's next _drainNext fires and shifts the queue.
   */
  function _drainNext() {
    const frame = displayQueueRef.current.shift();
    if (!frame) {
      displayDrainRef.current = null; // chain idle
      return;
    }

    dispatch({ type: 'LIVE_COUNT', payload: frame });
    onCountReceived?.(frame.count);

    if (displayQueueRef.current.length > 0) {
      // Advance absolute target by exactly 1 second.
      // delay = time remaining until that target (self-corrects if late).
      nextFrameTargetRef.current += 1000;
      const delay = Math.max(0, nextFrameTargetRef.current - Date.now());
      displayDrainRef.current = setTimeout(_drainNext, delay);
    } else {
      displayDrainRef.current = null;
    }
  }

  function _startDrain() {
    if (displayDrainRef.current !== null) return; // chain already running
    if (displayQueueRef.current.length === 0) return;
    // Anchor the first frame to now — guarantees zero initial lag for
    // single 1Hz frames and for the first frame of any burst batch.
    nextFrameTargetRef.current = Date.now();
    _drainNext(); // synchronous, no RAF
  }

  // ─────────────────────────────────────────────────────────────
  // BLE monitor (characteristic notification callback)
  // ─────────────────────────────────────────────────────────────

  async function _startMonitor(device) {
    dispatch({ type: 'STATUS', payload: BLE_STATUS.DISCOVERING });
    bleStreamBufRef.current.reset();

    try {
      await device.discoverAllServicesAndCharacteristics();
    } catch (e) {
      console.error('[BLE] Service discovery failed:', e.message, '| code:', e.errorCode);
      dispatch({ type: 'ERROR', payload: `Service discovery failed (code ${e.errorCode ?? '?'})` });
      isConnectingRef.current = false;
      return;
    }

    // Enumerate services to find the correct notify / write characteristics
    let notifySvcUUID  = null;
    let notifyCharUUID = null;
    try {
      const services = await device.services();
      for (const svc of services) {
        console.log('[BLE] Service:', svc.uuid);
        const chars = await svc.characteristics();
        for (const ch of chars) {
          console.log(
            `[BLE]   Char: ${ch.uuid}` +
            ` | notify=${ch.isNotifiable}` +
            ` | indicate=${ch.isIndicatable}` +
            ` | read=${ch.isReadable}` +
            ` | write=${ch.isWritableWithResponse}`,
          );
          const isPureNotify = (ch.isNotifiable || ch.isIndicatable) && !ch.isWritableWithResponse;
          if (!notifyCharUUID && isPureNotify) {
            notifySvcUUID  = svc.uuid;
            notifyCharUUID = ch.uuid;
          }
          if (ch.isWritableWithResponse || ch.isWritableWithoutResponse) {
            writeSvcUUIDRef.current  = svc.uuid;
            writeCharUUIDRef.current = ch.uuid;
            console.log('[BLE] Write char discovered:', ch.uuid);
          }
        }
      }
    } catch (e) {
      console.warn('[BLE] Could not enumerate services:', e.message);
    }

    const svcUUID  = notifySvcUUID  ?? UART_SERVICE_UUID;
    const charUUID = notifyCharUUID ?? UART_RX_CHAR_UUID;
    console.log(`[BLE] Monitoring  svc=${svcUUID}  char=${charUUID}`);

    const connectedAt = Date.now();
    dispatch({ type: 'MONITORING' });
    isConnectingRef.current = false;

    device.onDisconnected((error, dev) => {
      const aliveMs = Date.now() - connectedAt;
      console.log('[BLE] Disconnected:', dev?.id, `| alive ${aliveMs}ms`, error?.message ?? '');
      _stopMonitor();
      dispatch({ type: 'DISCONNECTED' });

      if (aliveMs < 2000 && retryCountRef.current < 3) {
        retryCountRef.current += 1;
        console.log(`[BLE] Stale connection — auto-retry #${retryCountRef.current} in 1.5 s …`);
        setTimeout(async () => {
          if (!isScanningRef.current && !isConnectingRef.current) {
            dispatch({ type: 'STATUS', payload: BLE_STATUS.CONNECTING });
            await _connectToDevice(dev);
          }
        }, 1500);
      } else {
        retryCountRef.current = 0;
      }
    });

    // ── The core notification callback ──────────────────────────────────────
    monitorSubRef.current = device.monitorCharacteristicForService(
      svcUUID,
      charUUID,
      (error, characteristic) => {
        if (error) {
          if (error.errorCode !== 205 && error.errorCode !== 2) {
            console.error('[BLE] Monitor error:', error.message, '| code:', error.errorCode);
            dispatch({ type: 'ERROR', payload: `Monitor error (code ${error.errorCode ?? '?'})` });
          }
          return;
        }

        // ── Gate: discard everything until startCollecting() is called ──────
        // This prevents frames emitted by the device before SRTC is confirmed
        // from ever reaching the display queue or count store.
        if (!collectingRef.current) return;

        const raw = decodeCharValue(characteristic?.value);
        if (!raw) return; // empty notification

        // ── RAW DATA LOG ──────────────────────────────────────────────────────
        console.log(`[BLE RAW] ${new Date().toISOString()} | ${JSON.stringify(raw)}`);

        // ── BLE Stream Mechanics ──────────────────────────────────────────────
        //
        // LAYER 1 — Firmware (nRF52810, 1 Hz):
        //   sprintf(txBuffer, "Counts,%lu,CurHV,%.3f!\r\n", count, hv); // ~24 bytes
        //   One BLE GATT Notification per frame.
        //
        // LAYER 2 — ATT fragmentation:
        //   Default ATT_MTU = 23 → 20 usable bytes/packet.
        //   A 24-byte frame is LL-fragmented into 2 packets.
        //   After MTU negotiation (often 185–512 bytes), the full frame fits
        //   in one packet.  With large MTU, two 1 Hz frames may be coalesced
        //   into a single notification by the Android BLE stack.
        //
        // LAYER 3 — React Native JS bridge:
        //   react-native-ble-plx base64-encodes the raw value; decodeCharValue()
        //   recovers the original bytes (including padding fix for boundary bytes).
        //
        // ── Stream Buffer / Accumulator ────────────────────────────────────────
        //
        //   bleStreamBufRef accumulates raw chunks across notifications and
        //   emits ONLY fully-terminated frames.  See createBleStreamBuffer()
        //   above for the full algorithm and edge-case documentation.
        //
        //   Wire stream example:
        //   ...Counts,21,CurHV,0.529!\r\nCounts,18,CurHV,0.530!\r\nCounts,25...
        //                              ↑─ 3-byte terminator consumed by split()
        //
        //   Fragment spanning two MTU packets:
        //     push("...0.529!\r")  → no "!\r\n" yet → tail retained, [] returned
        //     push("\nCounts,18,CurHV,0.530!\r\n") → delimiter found → [{count:21},{count:18}]

        // ── Push chunk → receive complete frames ──────────────────────────────
        const frames = bleStreamBufRef.current.push(raw);

        if (frames.length === 0) return; // fragment accumulating — nothing to do yet

        console.log('[BLE] Frames received:', JSON.stringify(frames));

        // ── FRAME COUNTING (no delays) ────────────────────────────────────
        // Push frames to the counting queue immediately for iteration logic.
        // This ensures iteration timings are not affected by display smoothing.
        for (const frame of frames) {
          frameQueueRef.current.push(frame);
        }

        // ── DISPLAY SMOOTHING (with delays) ──────────────────────────────
        // Push frames to the display queue with 1 Hz smoothing for React state.
        // This only affects visual updates, not the counting logic.
        for (const frame of frames) {
          displayQueueRef.current.push(frame);
        }

        // Direct call — _startDrain() is re-entrancy-safe via displayDrainRef.
        _startDrain();
      },
    );
  }

  async function _connectToDevice(device) {
    if (isConnectingRef.current) return;
    isConnectingRef.current = true;

    _stopScan();
    dispatch({ type: 'STATUS', payload: BLE_STATUS.CONNECTING });
    console.log('[BLE] Connecting to', device.name ?? device.localName ?? device.id);

    try { await managerRef.current.cancelDeviceConnection(device.id); }
    catch (_) { /* no stale connection — fine */ }

    try {
      const connected = await device.connect({ timeout: 10_000, autoConnect: false });
      console.log('[BLE] Connected:', connected.id);
      dispatch({ type: 'CONNECTED', payload: connected });
      await new Promise(resolve => setTimeout(resolve, 400));
      await _startMonitor(connected);
    } catch (e) {
      console.error('[BLE] Connection failed:', e.message, '| code:', e.errorCode);
      dispatch({ type: 'ERROR', payload: `Connection failed (code ${e.errorCode ?? '?'})` });
      isConnectingRef.current = false;
    }
  }

  // ─────────────────────────────────────────────────────────────
  // Public API
  // ─────────────────────────────────────────────────────────────

  const requestPermissions = useCallback(async () => {
    dispatch({ type: 'STATUS', payload: BLE_STATUS.REQUESTING });
    const granted = await requestAndroidPermissions();
    if (!granted) {
      dispatch({ type: 'STATUS', payload: BLE_STATUS.NO_PERM });
      Alert.alert('Permissions Required', 'Enable Bluetooth permissions in Android Settings.');
    } else {
      dispatch({ type: 'STATUS', payload: BLE_STATUS.IDLE });
    }
    return granted;
  }, []);

  const startScan = useCallback(async () => {
    const manager = managerRef.current;
    if (!manager) return;
    if (state.bleAdapterState !== BleState.PoweredOn) {
      Alert.alert('Bluetooth Off', 'Please enable Bluetooth first.');
      return;
    }
    if (isScanningRef.current || state.connectedDevice) return;

    if (Platform.OS === 'android') {
      const granted = await requestAndroidPermissions();
      if (!granted) { dispatch({ type: 'STATUS', payload: BLE_STATUS.NO_PERM }); return; }
    }

    _stopMonitor();
    isConnectingRef.current = false;
    isScanningRef.current   = true;
    dispatch({ type: 'SCANNING', payload: true });
    console.log('[BLE] Scan started — no UUID filter, open discovery');

    manager.startDeviceScan(null, { allowDuplicates: false }, async (error, device) => {
      if (error) {
        console.error('[BLE] Scan error:', error.message, '| code:', error.errorCode);
        dispatch({ type: 'ERROR', payload: `Scan error (code ${error.errorCode ?? '?'})` });
        _stopScan();
        return;
      }
      if (!device) return;
      const name = device.localName ?? device.name ?? '';
      if (!name) return;

      console.log('[BLE] Discovered:', name, '| RSSI:', device.rssi, '| ID:', device.id);
      dispatch({ type: 'DEVICE_FOUND', payload: { id: device.id, name, rssi: device.rssi ?? 0 } });
      if (name.toLowerCase().includes(AUTO_CONNECT_KEYWORD.toLowerCase())) {
        console.log('[BLE] Detector found (awaiting manual connect):', name);
      }
    });

    scanTimerRef.current = setTimeout(() => {
      if (isScanningRef.current) {
        console.warn('[BLE] Scan timeout — no device found.');
        _stopScan();
        dispatch({ type: 'STATUS', payload: BLE_STATUS.NOT_FOUND });
      }
    }, SCAN_TIMEOUT_MS);
  }, [state.bleAdapterState, state.connectedDevice]);

  const connectToDevice = useCallback(async (deviceId) => {
    const manager = managerRef.current;
    if (!manager || isConnectingRef.current) return;
    isConnectingRef.current = true;

    _stopScan();
    dispatch({ type: 'STATUS', payload: BLE_STATUS.CONNECTING });

    try { await manager.cancelDeviceConnection(deviceId); } catch (_) { }
    await new Promise(resolve => setTimeout(resolve, 300));

    try {
      const device = await manager.connectToDevice(deviceId, { timeout: 10_000, autoConnect: false });
      console.log('[BLE] Manually connected to:', device.id);
      dispatch({ type: 'CONNECTED', payload: device });
      await new Promise(resolve => setTimeout(resolve, 400));
      await _startMonitor(device);
    } catch (e) {
      console.error('[BLE] Manual connect failed:', e.message, '| code:', e.errorCode);
      dispatch({ type: 'ERROR', payload: `Connection failed (code ${e.errorCode ?? '?'})` });
      isConnectingRef.current = false;
    }
  }, []);

  const disconnect = useCallback(async () => {
    _stopMonitor();
    const device = state.connectedDevice;
    if (device) { try { await device.cancelConnection(); } catch (_) { } }
    dispatch({ type: 'DISCONNECTED' });
  }, [state.connectedDevice]);

  const stopScan = useCallback(() => {
    _stopScan();
    dispatch({ type: 'STATUS', payload: BLE_STATUS.IDLE });
  }, []);

  const reset = useCallback(() => {
    disconnect();
    dispatch({ type: 'RESET' });
  }, [disconnect]);

  const MAX_HV = 1250;

  const sendCommand = useCallback(async (text) => {
    const device = state.connectedDevice;
    if (!device) { console.warn('[BLE] sendCommand: no connected device'); return false; }

    // Safety guard: block any STHV command if HV exceeds MAX_HV (1250 V)
    if (text && text.startsWith('STHV ')) {
      const parts = text.replace('STHV ', '').replace('!', '').trim();
      const val = parseInt(parts, 10);
      if (Number.isFinite(val) && val > MAX_HV) {
        console.warn(`[BLE] Command blocked: STHV ${val} exceeds MAX_HV (${MAX_HV} V)`);
        return false;
      }
    }

    try {
      const encoded = encodeBase64(text);
      await device.writeCharacteristicWithResponseForService(
        writeSvcUUIDRef.current,
        writeCharUUIDRef.current,
        encoded,
      );
      console.log('[BLE] Command sent:', text);
      return true;
    } catch (e) {
      console.error('[BLE] sendCommand failed:', e.message, '| code:', e.errorCode);
      return false;
    }
  }, [state.connectedDevice]);

  /**
   * startCollecting()
   *
   * Opens the collection gate immediately. Call this before sending SRTC so
   * the first streaming frame is not dropped while the BLE write-response is
   * still in flight. The stream buffer is reset so any pre-warm partial
   * fragment cannot bleed into the first real frame.
   */
  const startCollecting = useCallback(() => {
    // Reset the stream buffer so no partial fragment from the previous run
    // can bleed into the new one.  The split-on-delimiter algorithm inside
    // createBleStreamBuffer guarantees the first real frame is always cleanly
    // extracted — no runArmedRef workaround needed.
    bleStreamBufRef.current.reset();

    collectingRef.current = true;
    lastRunStartAtRef.current = Date.now();

    console.log('[BLE] startCollecting: gate OPEN — stream buffer reset, frames will now be queued');
  }, []);

  /**
   * stopCollecting()
   *
   * Closes the collection gate.  Call this when STPC is sent or a run is
   * manually aborted.  In-flight frames that arrive after this point are
   * discarded, preventing stale data from appearing after the run ends.
   */
  const stopCollecting = useCallback(() => {
    collectingRef.current = false;
    console.log('[BLE] stopCollecting: gate CLOSED — incoming frames discarded');
  }, []);

  /**
   * clearQueue()
   *
   * Stops the drain timer and empties both queues (display + frame).
   * Call this between iterations or at run start to guarantee a clean slate.
   * The collection gate is intentionally NOT touched here — it remains in
   * whatever state the caller set it to.
   */
  const clearQueue = useCallback(() => {
    if (displayDrainRef.current !== null) {
      clearTimeout(displayDrainRef.current);
      displayDrainRef.current = null;
    }
    nextFrameTargetRef.current = 0;
    displayQueueRef.current = [];
    frameQueueRef.current   = [];
    console.log('[BLE] clearQueue: display and frame queues flushed');
  }, []);

  const popFrame = useCallback(() => {
    return frameQueueRef.current.shift() ?? null;
  }, []);

  const flushFrames = useCallback(() => {
    const frames = [...frameQueueRef.current];
    frameQueueRef.current = [];
    return frames;
  }, []);

  return {
    bleAdapterState : state.bleAdapterState,
    status          : state.status,
    connectedDevice : state.connectedDevice,
    liveCount       : state.liveCount,
    liveCountToken  : state.liveCountToken,
    errorMessage    : state.errorMessage,
    isScanning      : state.isScanning,
    isConnected     : state.status === BLE_STATUS.MONITORING,
    foundDevices    : state.foundDevices,
    requestPermissions,
    startScan,
    stopScan,
    connectToDevice,
    disconnect,
    reset,
    sendCommand,
    startCollecting,   // call after SRTC confirmed → opens frame gate
    stopCollecting,    // call after STPC / run abort → closes frame gate
    clearQueue,
    popFrame,
    flushFrames,
  };
}
