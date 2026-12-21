// Real-SDK check without a camera: feed a recorded clip of your face through SmartSpectra and see
// whether the breathing trace arrives and the exhale detector finds breaths in it.
//   SMARTSPECTRA_API_KEY=... npm run smoke path/to/face.mp4
// Use a 30 to 60 s clip, well lit, face and shoulders visible (Presage's guidance for useFile()).
import { SmartSpectraSDK, ProcessingStatus, breathingMetrics } from '@smartspectra/node-sdk';
import { decodeMetrics } from '@smartspectra/node-sdk/messages';
import { createExhaleDetector } from '../public/exhale.js';
import { createSampleFilter } from '../src/bridge.js';

const file = process.argv[2];
if (!file || !process.env.SMARTSPECTRA_API_KEY) {
  console.error('usage: SMARTSPECTRA_API_KEY=... npm run smoke face.mp4');
  process.exit(2);
}
const sdk = new SmartSpectraSDK({ apiKey: process.env.SMARTSPECTRA_API_KEY, requestedMetrics: [...breathingMetrics], enableTelemetry: false });
const filter = createSampleFilter();
const detector = createExhaleDetector();
const codes = new Map();
let samples = 0, firstT = null, lastT = null, events = [], rate = null;
sdk.on('validationStatus', (code) => codes.set(code, (codes.get(code) || 0) + 1));
sdk.on('error', (code, message) => { console.error(`SmartSpectra error ${code}: ${message}`); process.exitCode = 1; });
sdk.on('metrics', (buf) => {
  const m = decodeMetrics(buf);
  const s = filter(m.breathing?.upperTrace);
  if (s.length) { samples += s.length; firstT ??= s[0].t; lastT = s.at(-1).t; events.push(...detector.push(s)); }
  const br = m.breathing?.rate?.at(-1);
  if (br) rate = Number(br.value);
});
const settled = new Promise((resolve) => {
  let started = false;
  sdk.on('processingStatus', (st) => {
    if (st === ProcessingStatus.kRunning) started = true;
    // An auth or setup failure goes straight to kError without ever running.
    if (st === ProcessingStatus.kError || (started && st === ProcessingStatus.kIdle)) resolve();
  });
});
sdk.useFile(file);
try {
  sdk.start();
} catch (err) {
  console.error(`SmartSpectra start failed ${err.code}: ${err.message}`);
  process.exit(1);
}
await settled;
await sdk.destroy();
const span = firstT == null ? 0 : (lastT - firstT) / 1e6;
console.log(JSON.stringify({ traceSamples: samples, traceSeconds: Number(span.toFixed(1)), samplesPerSecond: span ? Number((samples / span).toFixed(1)) : 0, breathingRate: rate, exhaleEnds: events.length, exhaleEndTimesS: events.map((e) => Number(((e.t - firstT) / 1e6).toFixed(2))), validationCodes: Object.fromEntries(codes) }, null, 2));
if (!samples) { console.error('FAIL: no breathing trace samples'); process.exit(1); }
if (!events.length) console.error('WARN: trace arrived but no exhale ends were found; try the flip option (invert) or a longer clip');
