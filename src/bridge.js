// Bridges browser frames to a signal source and normalizes what comes back.
// Two sources share one interface:
//   createSdkSource: the real Presage SmartSpectra SDK (custom-input path, frames pushed by us)
//   createSimSource: a labelled simulation for tests and UI work without a camera or API key
// Both call emit(msg) with plain JSON messages:
//   {type:'status', status}            processing status (string)
//   {type:'validation', code, t, hint} SmartSpectra validation code (0 = OK)
//   {type:'breath', samples:[{t,v}]}   new chest breathing trace samples (t in µs)
//   {type:'rates', breathing, pulse}   latest rates (per minute) when the SDK reports them
//   {type:'error', code, message}

import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

// The SDK's sendFrame() is a synchronous native call on the JS thread. When the graph is backed up, it blocks
// until the graph drains, but the graph's workers are themselves waiting to deliver callbacks (metrics, status)
// onto that same JS thread: a deadlock (seen 2026-12-17, the whole server froze mid-session). So we call the same
// C function through koffi's .async, on a libuv worker, and keep at most one call in flight. This reaches into
// SDK internals (js/ffi.js, Session._sess), so the SDK version is pinned exactly in package.json.
function loadAsyncSend() {
  const ffi = require(path.join(path.dirname(require.resolve('@smartspectra/node-sdk/package.json')), 'js', 'ffi.js'));
  return ffi.readinessLibrary().func(
    'int smartspectra_session_send_frame(smartspectra_session_t *sess, const uint8_t *data, size_t data_len, '
    + 'int width, int height, int stride_bytes, int pixel_format, int64_t timestamp_us, _Out_ smartspectra_error_t *out_err)',
  );
}

// SmartSpectra aborts a session (error 11) when two frames are more than 2 s apart. On a loaded machine its graph
// can stall longer than that, so frames we could not send open such a gap. The clock maps capture time to an SDK
// time that closes any gap over GAP_US, and maps SDK timestamps in results back to capture time, so the shutter
// still reaches back to the right frame.
const GAP_US = 1.5e6;
export function createGapClock() {
  const segs = [{ from: -Infinity, offset: 0 }]; // sdk time >= from maps back by + offset
  let lastSdk = null;
  let gaps = 0;
  return {
    toSdk(t) {
      let off = segs[segs.length - 1].offset;
      if (lastSdk != null && t - off - lastSdk > GAP_US) {
        off = t - lastSdk - 33333;
        segs.push({ from: t - off, offset: off });
        gaps++;
      }
      lastSdk = t - off;
      return lastSdk;
    },
    toReal(sdkT) {
      for (let i = segs.length - 1; i >= 0; i--) if (sdkT >= segs[i].from) return sdkT + segs[i].offset;
      return sdkT;
    },
    get gaps() { return gaps; },
  };
}

const STATUS = { 0: 'uninitialized', 1: 'idle', 2: 'starting', 3: 'running', 4: 'stopping', 5: 'error' };

export const toNum = (x) => (x == null ? NaN : typeof x === 'object' && typeof x.toNumber === 'function' ? x.toNumber() : Number(x));

// Keeps only samples newer than the last one forwarded, whether the SDK sends deltas or windows.
export function createSampleFilter() {
  let lastT = -Infinity;
  return (list) => {
    const out = [];
    for (const m of list || []) {
      const t = toNum(m.timestamp);
      const v = toNum(m.value);
      if (t > lastT && Number.isFinite(v)) out.push({ t, v });
    }
    out.sort((a, b) => a.t - b.t);
    if (out.length) lastT = out[out.length - 1].t;
    return out;
  };
}

export async function createSdkSource({ apiKey, telemetry = false, emit }) {
  if (!apiKey) throw new Error('SMARTSPECTRA_API_KEY is not set');
  const { SmartSpectraSDK, PixelFormat, breathingMetrics } = await import('@smartspectra/node-sdk');
  const { decodeMetrics } = await import('@smartspectra/node-sdk/messages');
  const sdk = new SmartSpectraSDK({
    apiKey,
    requestedMetrics: [...breathingMetrics], // chest + abdomen trace and breathing rate; nothing else is needed
    enableTelemetry: telemetry,
  });
  let running = false;
  let failed = false;
  let stopping = false;
  let lastFrameT = null;
  let diagSent = false;
  const chest = createSampleFilter();
  const clock = createGapClock();
  sdk.on('processingStatus', (s) => {
    running = s === 3;
    emit({ type: 'status', status: STATUS[s] ?? String(s) });
  });
  sdk.on('validationStatus', (code, t, hint) => emit({ type: 'validation', code, t: clock.toReal(Number(t)), hint }));
  sdk.on('error', (code, message) => {
    failed = true;
    running = false;
    emit({ type: 'error', code, message });
  });
  sdk.on('metrics', (buf) => {
    const m = decodeMetrics(buf);
    const samples = chest(m.breathing?.upperTrace).map((x) => ({ t: clock.toReal(x.t), v: x.v }));
    if (samples.length) {
      if (!diagSent && lastFrameT != null) {
        // The shutter assumes trace timestamps are the capture timestamps we sent. Report the gap once
        // so a clock mismatch shows up on screen instead of as photos of the wrong moment.
        diagSent = true;
        emit({ type: 'diag', lagMs: Math.round((lastFrameT - samples[samples.length - 1].t) / 1000) });
      }
      emit({ type: 'breath', samples });
    }
    const br = m.breathing?.rate?.at(-1);
    const pr = m.cardio?.pulseRate?.at(-1);
    if (br || pr) {
      emit({
        type: 'rates',
        breathing: br ? { value: toNum(br.value), confidence: toNum(br.confidence), stable: !!br.stable } : null,
        pulse: pr ? { value: toNum(pr.value), confidence: toNum(pr.confidence), stable: !!pr.stable } : null,
      });
    }
  });
  sdk.useCustomInput();
  sdk.start();
  const sendAsync = loadAsyncSend();
  const sess = sdk._session?._sess;
  if (!sess) throw new Error('SmartSpectra SDK internals changed (no session handle); check the pinned version');
  let inFlight = null; // the pending native send, if any
  let dropped = 0;
  let maxSendMs = 0;
  let maxGapMs = 0;
  let lastSentT = null;
  return {
    kind: 'sdk',
    sendFrame(rgba, width, height, tUs) {
      if (failed || stopping) return false;
      if (inFlight) { dropped++; return false; } // the graph is busy; a fresh frame will follow in 33 ms
      lastFrameT = tUs;
      if (lastSentT != null) maxGapMs = Math.max(maxGapMs, (tUs - lastSentT) / 1000);
      lastSentT = tUs;
      const err = {};
      const t0 = performance.now();
      inFlight = new Promise((resolve) => {
        sendAsync.async(sess, rgba, rgba.byteLength, width, height, width * 4, PixelFormat.kRGBA, BigInt(clock.toSdk(tUs)), err, (e, rc) => {
          inFlight = null;
          maxSendMs = Math.max(maxSendMs, performance.now() - t0);
          if (e || rc !== 0) {
            failed = true;
            emit({ type: 'error', code: err.code ?? -1, message: e?.message || err.message || `sendFrame failed (${rc})` });
          }
          resolve();
        });
      });
      return true;
    },
    get running() { return running; },
    get stats() { return { dropped, maxSendMs: Math.round(maxSendMs), maxGapMs: Math.round(maxGapMs), gapsClosed: clock.gaps }; },
    async stop() {
      stopping = true;
      await inFlight; // never tear down under a native call
      try { await sdk.stopAsync(); } catch { /* already stopped or failed */ }
      await sdk.destroy();
    },
  };
}

// Simulation: a slow, slightly irregular breath (about 12 per minute) computed from the frame
// timestamps the page sends, delivered with a delay like a real pipeline. Clearly labelled in the UI.
export function createSimSource({ emit, delayMs = 1200, periodS = 5, setTimeoutImpl = setTimeout } = {}) {
  let frames = 0;
  let stopped = false;
  let diagSent = false;
  emit({ type: 'status', status: 'running' });
  return {
    kind: 'sim',
    sendFrame(_rgba, _w, _h, tUs) {
      if (stopped) return false;
      frames++;
      const s = tUs / 1e6;
      const v = Math.sin((2 * Math.PI * s) / periodS + 0.6 * Math.sin(s / 7)) + 0.03 * Math.sin(s * 13);
      setTimeoutImpl(() => {
        if (stopped) return;
        if (!diagSent) { diagSent = true; emit({ type: 'diag', lagMs: delayMs }); } // the simulated delay, shown like the real one
        emit({ type: 'breath', samples: [{ t: tUs, v }] });
        if (frames % 30 === 0) {
          emit({ type: 'validation', code: 0, t: tUs, hint: 'simulated' });
          emit({ type: 'rates', breathing: { value: 60 / periodS, confidence: 100, stable: true }, pulse: null });
        }
      }, delayMs);
      return true;
    },
    get running() { return !stopped; },
    async stop() { stopped = true; emit({ type: 'status', status: 'idle' }); },
  };
}
