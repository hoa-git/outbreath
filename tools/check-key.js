// Checks an API key and the real SDK pipeline without a camera or a face.
//   SMARTSPECTRA_API_KEY=... npm run check-key
// Pushes 8 s of plain gray frames through the same custom-input path the booth uses. A working key reaches
// "running" and SmartSpectra answers every frame with validation code 1 (no face found). Uses under one credit.
import { createSdkSource } from '../src/bridge.js';

const apiKey = process.env.SMARTSPECTRA_API_KEY;
if (!apiKey) {
  console.error('usage: SMARTSPECTRA_API_KEY=... npm run check-key');
  process.exit(2);
}
const W = 640, H = 480, SECONDS = 8;
const statuses = [];
const codes = new Map();
let error = null;
const source = await createSdkSource({
  apiKey,
  emit: (m) => {
    if (m.type === 'status' && statuses.at(-1) !== m.status) statuses.push(m.status);
    if (m.type === 'validation') codes.set(m.code, (codes.get(m.code) || 0) + 1);
    if (m.type === 'error') error ??= m;
  },
});
const frame = Buffer.alloc(W * H * 4, 128);
let last = 0;
const nowUs = () => (last = Math.max(Math.round((performance.timeOrigin + performance.now()) * 1000), last + 1));
const end = Date.now() + SECONDS * 1000;
while (Date.now() < end && !error) {
  source.sendFrame(frame, W, H, nowUs());
  await new Promise((r) => setTimeout(r, 33));
}
await source.stop();
const ok = !error && statuses.includes('running') && codes.size > 0;
console.log(JSON.stringify({ ok, statuses, validationCodes: Object.fromEntries(codes), error }, null, 2));
process.exit(ok ? 0 : 1);
