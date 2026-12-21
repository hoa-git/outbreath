// End to end through the real server and WebSocket, using the simulated source.
import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer } from '../server.js';
import { createExhaleDetector } from '../public/exhale.js';
import { createSampleFilter, toNum } from '../src/bridge.js';

test('frames in, breathing trace and exhale ends out (simulated source)', async () => {
  const { server, port } = await startServer({ port: 0, sim: true, log: () => {} });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/signal`, { origin: `http://127.0.0.1:${port}` });
  const got = { breath: [], status: [], source: null };
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === 'breath') got.breath.push(...m.samples);
    if (m.type === 'status') got.status.push(m.status);
    if (m.type === 'source') got.source = m.kind;
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'start' }));
  await new Promise((r) => setTimeout(r, 100));
  const w = 8, h = 6;
  // 16 s of frames, sent fast with synthetic timestamps 33 ms apart
  for (let i = 0; i < 480; i++) {
    const buf = Buffer.alloc(16 + w * h * 4);
    buf.writeDoubleLE(1.7e15 + i * 33333, 0);
    buf.writeUInt32LE(w, 8);
    buf.writeUInt32LE(h, 12);
    ws.send(buf);
  }
  ws.send(Buffer.alloc(10)); // malformed frame is ignored
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal(got.source, 'sim');
  assert.equal(got.breath.length, 480);
  const ev = createExhaleDetector().push(got.breath);
  assert.ok(ev.length >= 2, `expected exhale ends in 16 s of simulated breathing, got ${ev.length}`);
  ws.send(JSON.stringify({ type: 'stop' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(got.status.includes('idle'));
  ws.close();
  server.close();
});

test('connections from other origins are refused', async () => {
  const { server, port } = await startServer({ port: 0, sim: true, log: () => {} });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/signal`, { origin: 'https://evil.example' });
  const code = await new Promise((r) => ws.on('close', (c) => r(c)));
  assert.equal(code, 1008);
  server.close();
});

test('sample filter keeps only new samples and handles protobuf Long timestamps', () => {
  const f = createSampleFilter();
  const long = (n) => ({ toNumber: () => n });
  assert.deepEqual(f([{ timestamp: long(2), value: 0.5 }, { timestamp: long(1), value: 0.1 }]), [{ t: 1, v: 0.1 }, { t: 2, v: 0.5 }]);
  assert.deepEqual(f([{ timestamp: '2', value: 0.5 }, { timestamp: 3, value: 0.7 }]), [{ t: 3, v: 0.7 }]);
  assert.ok(Number.isNaN(toNum(undefined)));
});

test('hosted mode: passphrase required, tunnel origin allowed, one session at a time, JPEG frames decoded', async () => {
  const pass = 'correct-horse-battery-staple';
  const { server, port } = await startServer({ port: 0, sim: true, pass, log: () => {} });
  const host = `127.0.0.1:${port}`;
  const cfg = async (k) => (await fetch(`http://${host}/config?k=${k}`)).json();
  assert.deepEqual(await cfg('nope'), { sim: true, hasKey: false, hosted: true, authorized: false });
  assert.equal((await cfg(pass)).authorized, true);

  const open = (k, origin = `https://${host}`) => new WebSocket(`ws://${host}/signal?k=${k}`, { origin, headers: { host } });
  const bad = open('nope');
  assert.equal(await new Promise((r) => bad.on('close', (c) => r(c))), 1008);

  const msgs = (ws) => { const got = []; ws.on('message', (d) => got.push(JSON.parse(d.toString()))); return got; };
  const a = open(pass);
  const gotA = msgs(a);
  await new Promise((r) => a.on('open', r));
  a.send(JSON.stringify({ type: 'start' }));
  const b = open(pass);
  const gotB = msgs(b);
  await new Promise((r) => b.on('open', r));
  await new Promise((r) => setTimeout(r, 50));
  b.send(JSON.stringify({ type: 'start' }));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(gotB.some((m) => m.type === 'error' && m.code === -2), 'second session refused');

  const w = 16, h = 8;
  const { default: jpeg } = await import('jpeg-js');
  const jpg = jpeg.encode({ data: Buffer.alloc(w * h * 4, 128), width: w, height: h }, 80).data;
  for (let i = 0; i < 3; i++) {
    const head = Buffer.alloc(16);
    head.writeDoubleLE(1.7e15 + i * 33333, 0); head.writeUInt32LE(w, 8); head.writeUInt32LE(h, 12);
    a.send(Buffer.concat([head, jpg]));
  }
  await new Promise((r) => setTimeout(r, 1400));
  assert.equal(gotA.filter((m) => m.type === 'breath').length, 3);
  a.close(); b.close();
  server.close();
});

test('gap clock closes SDK-facing gaps over 1.5 s and maps results back to capture time', async () => {
  const { createGapClock } = await import('../src/bridge.js');
  const c = createGapClock();
  assert.equal(c.toSdk(1_000_000), 1_000_000);
  assert.equal(c.toSdk(1_033_333), 1_033_333);
  const s = c.toSdk(13_000_000); // a 12 s stall
  assert.equal(s, 1_066_666);
  assert.equal(c.toSdk(13_033_333), 1_099_999);
  assert.equal(c.gaps, 1);
  assert.equal(c.toReal(1_033_333), 1_033_333); // before the gap: unchanged
  assert.equal(c.toReal(1_066_666), 13_000_000);
  assert.equal(c.toReal(1_099_999), 13_033_333);
});
