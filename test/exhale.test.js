import test from 'node:test';
import assert from 'node:assert/strict';
import { createExhaleDetector, createStillnessLog, createFrameRing, createShutter } from '../public/exhale.js';

// 30 samples per second of a breathing-like wave, with optional noise.
function wave({ seconds = 30, period = 5, amp = 1, noise = 0, invert = false, rate = 30 } = {}) {
  const out = [];
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 2;
  for (let i = 0; i < seconds * rate; i++) {
    const t = 1_700_000_000_000_000 + Math.round((i * 1e6) / rate);
    const v = amp * Math.sin((2 * Math.PI * i) / (rate * period)) + noise * rnd();
    out.push({ t, v: invert ? -v : v });
  }
  return out;
}

test('finds one exhale end per breath, at the bottom of the trace', () => {
  const samples = wave({ seconds: 30, period: 5 });
  const ev = createExhaleDetector().push(samples);
  // 6 breaths in 30 s; the first trough comes before 4 s of history, so 5 are reported.
  assert.ok(ev.length >= 4 && ev.length <= 6, `got ${ev.length}`);
  for (const e of ev) {
    const s = samples.find((x) => x.t === e.t);
    assert.ok(s.v < -0.95, `trough value ${s.v} should be near the minimum`);
    assert.ok(e.t - e.exhaleStartT > 2e6 && e.t - e.exhaleStartT < 3e6, 'exhale lasts about half a breath');
  }
});

test('ignores noise and small wiggles', () => {
  const flat = wave({ seconds: 20, amp: 0.02, noise: 0.01 });
  // pad the range with one real breath first so the detector knows what a breath looks like
  const breath = wave({ seconds: 5, period: 5 }).map((s) => ({ ...s, t: s.t - 6e6 }));
  const ev = createExhaleDetector().push([...breath, ...flat]);
  assert.ok(ev.length <= 1, `noise produced ${ev.length} exhale ends`);
  const noisy = createExhaleDetector().push(wave({ seconds: 30, noise: 0.15 }));
  assert.ok(noisy.length >= 4 && noisy.length <= 6, `noisy breathing gave ${noisy.length}`);
});

test('flip handles a trace that goes down on inhale', () => {
  const samples = wave({ seconds: 30, invert: true });
  const ev = createExhaleDetector({ invert: true }).push(samples);
  for (const e of ev) assert.ok(samples.find((x) => x.t === e.t).v > 0.95);
  assert.ok(ev.length >= 4);
});

test('repeated or out-of-order samples are ignored (SDK may resend a window)', () => {
  const samples = wave({ seconds: 30 });
  const d = createExhaleDetector();
  const a = d.push(samples.slice(0, 500));
  const b = d.push(samples.slice(300, 900)); // overlaps the first batch
  const once = createExhaleDetector().push(samples);
  assert.equal(a.length + b.length, once.length);
});

test('stillness uses the code in force when the exhale started', () => {
  const s = createStillnessLog();
  s.report(12, 100); // moving
  assert.equal(s.stillBetween(200, 300), false, 'still moving, no new report yet');
  s.report(0, 400);
  assert.equal(s.stillBetween(500, 900), true);
  s.report(3, 700);
  assert.equal(s.stillBetween(500, 900), false);
});

test('frame ring returns the nearest frame and forgets old ones', () => {
  const r = createFrameRing(1e6);
  for (let t = 0; t <= 3e6; t += 100e3) r.add(t, `f${t}`);
  assert.equal(r.nearest(2_540_000).data, 'f2500000');
  assert.equal(r.nearest(500_000), null, 'older than the ring keeps');
  assert.equal(r.oldest, 2e6);
});

test('shutter takes the frame just after the exhale end, skips movement, stops at the limit', () => {
  const ring = createFrameRing(10e6);
  for (let t = 0; t <= 9e6; t += 100e3) ring.add(t, t);
  const still = createStillnessLog();
  still.report(0, 0);
  const sh = createShutter({ maxShots: 2 });
  const ev = { t: 3e6, exhaleStartT: 0.5e6 };
  const a = sh.consider(ev, still, ring);
  assert.equal(a.take, true);
  assert.ok(Math.abs(a.frame.data - 3.15e6) <= 50e3, 'nearest frame to 150 ms after the exhale end');
  still.report(12, 5e6);
  assert.equal(sh.consider({ t: 6e6, exhaleStartT: 4e6 }, still, ring).reason, 'moved');
  still.report(0, 6.5e6);
  assert.equal(sh.consider({ t: 8e6, exhaleStartT: 6.6e6 }, still, ring).take, true);
  assert.equal(sh.consider({ t: 8.5e6, exhaleStartT: 8.1e6 }, still, ring).reason, 'done');
});

test('"show your chest" never blocks a photo or counts as moving; other codes are named', () => {
  const ring = createFrameRing(10e6);
  for (let t = 0; t <= 9e6; t += 100e3) ring.add(t, t);
  const ev = { t: 3e6, exhaleStartT: 0.5e6 };
  const chest = createStillnessLog();
  chest.report(7, 0);
  chest.report(7, 2e6);
  assert.equal(createShutter().consider(ev, chest, ring).take, true);
  chest.report(3, 2.5e6);
  const d = createShutter().consider(ev, chest, ring);
  assert.deepEqual([d.take, d.reason, d.code], [false, 'framing', 3]);
});
