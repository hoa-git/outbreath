// Outbreath local server. Serves the page on 127.0.0.1 only and relays camera frames from the
// page to SmartSpectra over a local WebSocket. Frames live in memory for one call and are dropped.
//
//   SMARTSPECTRA_API_KEY=... npm start        real SDK
//   npm run sim                               simulated signal, no camera data leaves the page
//   OUTBREATH_PASS=... npm start              hosted: still binds 127.0.0.1, but a tunnel in front lets one remote
//                                             browser in. The page must carry the passphrase (#k=...), only one
//                                             session runs at a time, and each is capped, so strangers cannot burn credits.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import jpeg from 'jpeg-js';
import { createSdkSource, createSimSource } from './src/bridge.js';

const PUBLIC = path.join(import.meta.dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const HEADER_BYTES = 16; // float64 timestamp (µs) + uint32 width + uint32 height
const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;

const digest = (x) => crypto.createHash('sha256').update(String(x ?? '')).digest();
export const passOk = (given, pass) => !pass || crypto.timingSafeEqual(digest(given), digest(pass));

// Frame payload after the header: raw RGBA (local) or a JPEG (hosted, to fit a home upload link).
export function decodeFrame(payload, w, h) {
  if (payload.length === w * h * 4) return payload;
  if (payload[0] !== 0xff || payload[1] !== 0xd8) return null;
  try {
    const img = jpeg.decode(payload, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 64 });
    return img.width === w && img.height === h ? Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length) : null;
  } catch {
    return null;
  }
}

export function startServer({
  port = 5177, sim = false, apiKey = process.env.SMARTSPECTRA_API_KEY, pass = process.env.OUTBREATH_PASS || '',
  maxSessionMs = 10 * 60e3, log = console.log,
} = {}) {
  const hosted = !!pass;
  let active = 0; // SDK sessions running now; hosted mode allows one
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/config') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ sim, hasKey: !!apiKey, hosted, authorized: passOk(url.searchParams.get('k'), pass) }));
    }
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.join(PUBLIC, path.normalize(rel));
    if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file)) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });

  const wss = new WebSocketServer({ server, path: '/signal', maxPayload: 8 * 1024 * 1024 });
  wss.on('connection', (ws, req) => {
    // Only the page this server served may connect: locally that is 127.0.0.1, hosted it is the tunnel's own
    // https origin, and hosted connections must also carry the passphrase.
    const origin = req.headers.origin || '';
    const sameOrigin = hosted && origin === `https://${req.headers.host}`;
    if (!LOCAL_ORIGIN.test(origin) && !sameOrigin) return ws.close(1008, 'local only');
    if (!passOk(new URL(req.url, 'http://127.0.0.1').searchParams.get('k'), pass)) return ws.close(1008, 'wrong passphrase');
    let source = null;
    let lastT = -Infinity;
    let capTimer = null;
    let frames = 0, bytes = 0, startedAt = 0, lastArrival = 0, maxArrivalGapMs = 0;
    const emit = (msg) => {
      if (msg.type === 'error') log(`sdk error ${msg.code}: ${msg.message}`);
      return ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));
    };
    const stop = async (why) => {
      if (!source) return;
      const s = source;
      source = null;
      active--;
      clearTimeout(capTimer);
      await s.stop();
      const secs = (Date.now() - startedAt) / 1000;
      log(`session stopped (${why}): ${frames} frames in ${secs.toFixed(0)} s, ${(frames / secs).toFixed(1)} fps, `
        + `${frames ? (bytes / frames / 1024).toFixed(0) : 0} KB per frame, ${((bytes * 8) / secs / 1e6).toFixed(1)} Mbit/s in, longest network gap ${maxArrivalGapMs} ms, `
        + `sdk ${JSON.stringify(s.stats ?? {})}`);
    };

    ws.on('message', async (data, isBinary) => {
      if (isBinary) {
        if (!source || data.length < HEADER_BYTES) return;
        const view = new DataView(data.buffer, data.byteOffset, HEADER_BYTES);
        const t = Math.round(view.getFloat64(0, true));
        const w = view.getUint32(8, true);
        const h = view.getUint32(12, true);
        if (!(t > lastT) || w * h > 4096 * 4096) return; // the SDK needs strictly increasing timestamps
        const rgba = decodeFrame(data.subarray(HEADER_BYTES), w, h);
        if (!rgba) return;
        lastT = t;
        const now = Date.now();
        if (lastArrival) maxArrivalGapMs = Math.max(maxArrivalGapMs, now - lastArrival);
        lastArrival = now;
        frames++;
        bytes += data.length;
        source.sendFrame(rgba, w, h, t);
        return;
      }
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg.type === 'start' && !source) {
        startedAt = Date.now();
        if (hosted && active > 0) return emit({ type: 'error', code: -2, message: 'Another session is already running. Close the other tab and reload.' });
        active++;
        try {
          source = sim ? createSimSource({ emit }) : await createSdkSource({ apiKey, telemetry: !!msg.telemetry, emit });
          if (ws.readyState !== ws.OPEN) return stop('page closed while starting');
          emit({ type: 'source', kind: source.kind });
          log(`session started (${source.kind}, telemetry ${msg.telemetry ? 'on' : 'off'})`);
          if (hosted) {
            capTimer = setTimeout(() => {
              emit({ type: 'error', code: -3, message: `Session limit (${maxSessionMs / 60e3} min) reached. Reload to start again.` });
              stop('time limit');
            }, maxSessionMs);
          }
        } catch (err) {
          active--;
          emit({ type: 'error', code: -1, message: err.message });
        }
      } else if (msg.type === 'stop') {
        await stop('done');
      }
    });
    ws.on('close', () => stop('page closed'));
  });

  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, wss, port: server.address().port })));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const sim = process.argv.includes('--sim');
  const port = Number(process.env.PORT || 5177);
  if (process.env.OUTBREATH_PASS && process.env.OUTBREATH_PASS.length < 16) {
    console.error('OUTBREATH_PASS must be at least 16 characters.');
    process.exit(1);
  }
  if (!sim && !process.env.SMARTSPECTRA_API_KEY) {
    console.error('Set SMARTSPECTRA_API_KEY (from physiology.presagetech.com), or run `npm run sim` for the simulated signal.');
    process.exit(1);
  }
  const { port: p } = await startServer({ port, sim });
  console.log(`Outbreath ${sim ? '(SIMULATED signal) ' : ''}${process.env.OUTBREATH_PASS ? '(hosted, passphrase required) ' : ''}on http://127.0.0.1:${p}`);
}
