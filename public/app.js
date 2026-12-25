import { createExhaleDetector, createStillnessLog, createFrameRing, createShutter } from './exhale.js';

const $ = (id) => document.getElementById(id);
const SDK_W = 640; // frames sent to SmartSpectra are scaled to this width
const PHOTO_EVERY = 3; // keep every 3rd frame (~10 fps) as a full-resolution photo candidate
const MAX_SHOTS = 6;
const HINTS = {
  0: 'OK', 1: 'No face found', 2: 'More than one face', 3: 'Center your face', 4: 'Move closer or back',
  5: 'Too dark', 6: 'Too bright', 7: 'Show your chest', 10: 'Camera adjusting', 11: 'Frame rate too low',
  12: 'Hold still', 13: 'Move back a little', 14: 'Move a little closer', 15: 'Lower the camera or sit up',
  16: 'Raise the camera', 17: 'Look at the lens',
};
// Longer advice for the video overlay. Code 7 is the SDK's kChestNotVisible: shoulders in view are not enough.
const ADVICE = { 7: 'Show your chest: tilt the screen down or sit further back' };

// Hosted mode: the link carries a passphrase in its hash (#k=...), which never reaches server logs as a path.
// It moves to this tab's session storage at once, so a screen recording of the address bar does not show it.
const linkPass = new URLSearchParams(location.hash.slice(1)).get('k');
if (linkPass) {
  sessionStorage.setItem('pass', linkPass);
  history.replaceState(null, '', location.pathname);
}
const pass = linkPass || sessionStorage.getItem('pass') || '';
const config = await (await fetch(`/config?k=${encodeURIComponent(pass)}`)).json();
$('simBadge').hidden = !config.sim;
if (config.hosted) {
  $('whereFrames').innerHTML = '<strong>Where frames go:</strong> from this page, over an encrypted connection, to the Outbreath'
    + ' process hosting this demo, which passes them to the SmartSpectra SDK. Outbreath never writes frames to disk.';
  if (!config.authorized) {
    $('agree').disabled = true;
    $('startErr').textContent = 'This link is missing its passphrase. Open the full link from the email (it ends with #k=...).';
  }
}

let ws, stream, pumpTimer, simTimer;
let detector, stillness, ring, shutter;
let invert = false;
let frameNo = 0;
let lastTs = 0;
let startedAt = 0; // performance.now() when the camera came on, for time-to-first-trace
let shots = []; // {url, t, kind, note}
let marks = []; // {t, taken}
let trace = []; // {t, v} for drawing

const nowUs = () => {
  // Epoch microseconds on a monotonic clock; strictly increasing as the SDK requires.
  const t = Math.round((performance.timeOrigin + performance.now()) * 1000);
  lastTs = Math.max(t, lastTs + 1);
  return lastTs;
};

$('agree').addEventListener('change', (e) => ($('startBtn').disabled = !e.target.checked));
$('startBtn').addEventListener('click', start);
$('doneBtn').addEventListener('click', finish);
$('againBtn').addEventListener('click', () => location.reload());
$('flipBtn').addEventListener('click', () => {
  invert = !invert;
  detector = createExhaleDetector({ invert });
  marks = [];
  $('guide').textContent = invert ? 'Flipped. Breathe in slowly, then let it all out.' : 'Breathe in slowly, then let it all out.';
});
$('countdownBtn').addEventListener('click', countdownShot);

async function getStream() {
  if (!config.sim) {
    return navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' }, audio: false });
  }
  // Simulation: a drawn placeholder instead of a camera, so nothing personal is ever captured.
  const c = document.createElement('canvas');
  c.width = 1280; c.height = 720;
  const g = c.getContext('2d');
  const draw = () => {
    const s = performance.now() / 1000;
    const k = Math.sin((2 * Math.PI * s) / 5);
    g.fillStyle = '#2b3a3f'; g.fillRect(0, 0, 1280, 720);
    g.fillStyle = '#c9b8a6';
    g.beginPath(); g.ellipse(640, 330, 120, 150, 0, 0, Math.PI * 2); g.fill();
    g.beginPath(); g.ellipse(640, 720, 300, 150 + 8 * k, 0, Math.PI, 0); g.fill();
    g.fillStyle = '#f0e6da'; g.font = '28px sans-serif'; g.textAlign = 'center';
    g.fillText('SIMULATED SITTER (no camera)', 640, 80);
  };
  simTimer = setInterval(draw, 33);
  draw();
  return c.captureStream(30);
}

async function start() {
  $('startErr').textContent = '';
  try {
    stream = await getStream();
  } catch (err) {
    $('startErr').textContent = `Camera not available: ${err.message}. Nothing was recorded.`;
    return;
  }
  const video = $('video');
  video.srcObject = stream;
  video.classList.toggle('unmirrored', config.sim);
  await video.play();
  $('camBadge').hidden = false;
  $('consent').hidden = true;
  $('booth').hidden = false;
  startedAt = performance.now();

  detector = createExhaleDetector({ invert });
  stillness = createStillnessLog();
  ring = createFrameRing(8e6);
  shutter = createShutter({ maxShots: MAX_SHOTS });

  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/signal?k=${encodeURIComponent(pass)}`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'start', telemetry: $('telemetry').checked }));
    pump(video);
  };
  ws.onmessage = (e) => onSignal(JSON.parse(e.data));
  ws.onclose = (e) => {
    $('statusText').textContent = 'disconnected';
    if (e.reason) $('guide').textContent = `Disconnected: ${e.reason}.`;
  };
  requestAnimationFrame(drawTrace);
}

function pump(video) {
  const h = Math.round((SDK_W * video.videoHeight) / video.videoWidth);
  const small = new OffscreenCanvas(SDK_W, h);
  const sg = small.getContext('2d', { willReadFrequently: true });
  const big = document.createElement('canvas');
  big.width = video.videoWidth; big.height = video.videoHeight;
  const bg = big.getContext('2d');
  // Locally frames go as raw RGBA. Hosted, they cross a home upload link, so they go as JPEG (about 20x smaller)
  // and the send queue is kept short: a stale frame is worse than a dropped one.
  const maxQueued = config.hosted ? 256e3 : 8e6;
  let encoding = false;
  const headerFor = (t) => {
    const header = new ArrayBuffer(16);
    const view = new DataView(header);
    view.setFloat64(0, t, true); view.setUint32(8, SDK_W, true); view.setUint32(12, h, true);
    return header;
  };
  pumpTimer = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > maxQueued || encoding) return; // drop a frame rather than queue
    const t = nowUs();
    sg.drawImage(video, 0, 0, SDK_W, h);
    if (config.hosted) {
      encoding = true;
      small.convertToBlob({ type: 'image/jpeg', quality: 0.7 })
        .then((jpg) => ws.readyState === WebSocket.OPEN && ws.send(new Blob([headerFor(t), jpg])))
        .finally(() => (encoding = false));
    } else {
      ws.send(new Blob([headerFor(t), sg.getImageData(0, 0, SDK_W, h).data]));
    }
    if (frameNo++ % PHOTO_EVERY === 0) {
      bg.drawImage(video, 0, 0, big.width, big.height);
      const p = new Promise((resolve) => big.toBlob(resolve, 'image/jpeg', 0.92));
      ring.add(t, p);
    }
  }, 33);
}

function onSignal(msg) {
  if (msg.type === 'status') $('statusText').textContent = msg.status;
  else if (msg.type === 'source') $('statusText').textContent = msg.kind === 'sim' ? 'simulated' : 'SmartSpectra';
  else if (msg.type === 'error') {
    $('statusText').textContent = 'error';
    $('guide').textContent = `SmartSpectra error ${msg.code}: ${msg.message}`;
  } else if (msg.type === 'diag') {
    console.info(`trace arrives ${msg.lagMs} ms after capture`);
    $('lagText').textContent = `${msg.lagMs} ms`;
    if (Math.abs(msg.lagMs) > 10000) {
      $('guide').textContent = `Trace clock does not match frame clock (${msg.lagMs} ms). Photos would be mistimed.`;
      shutter.reset();
      ring = createFrameRing(0);
    }
  } else if (msg.type === 'validation') {
    stillness.report(msg.code, msg.t);
    $('hintText').textContent = HINTS[msg.code] ?? (msg.hint || `code ${msg.code}`);
    // Until the trace arrives, framing is the only thing the sitter can fix, so say it where they are looking.
    if (!trace.length) $('guide').textContent = msg.code === 0 ? 'Sit still, look at the lens, breathe normally.' : `${ADVICE[msg.code] ?? HINTS[msg.code] ?? msg.hint ?? 'Adjust your framing'}.`;
  } else if (msg.type === 'rates' && msg.breathing) {
    const b = msg.breathing;
    $('rateText').textContent = b.stable ? `${b.value.toFixed(1)} / min` : 'settling';
  } else if (msg.type === 'breath') {
    if (!trace.length) console.info(`first breathing trace ${((performance.now() - startedAt) / 1000).toFixed(1)} s after the camera came on`);
    trace.push(...msg.samples);
    const cutoff = trace[trace.length - 1].t - 20e6;
    while (trace.length && trace[0].t < cutoff) trace.shift();
    if (shutter.shots === 0 && marks.length === 0) $('guide').textContent = 'Breathe in slowly, then let it all out.';
    for (const ev of detector.push(msg.samples)) onExhaleEnd(ev);
  }
}

async function onExhaleEnd(ev) {
  const decision = shutter.consider(ev, stillness, ring);
  marks.push({ t: ev.t, taken: decision.take });
  if (!decision.take) {
    if (decision.reason === 'moved') $('guide').textContent = 'You moved during that breath. Stay still for the next one.';
    if (decision.reason === 'framing') $('guide').textContent = `Skipped that breath: ${HINTS[decision.code] ?? 'framing not ready'}.`;
    if (decision.reason === 'frame_gone') $('guide').textContent = 'Skipped that breath: the signal arrived too late. Keep breathing slowly.';
    if (decision.reason === 'done') finish();
    return;
  }
  const blob = await decision.frame.data;
  addShot(blob, decision.frame.t, 'exhale', `${((decision.frame.t - ev.t) / 1000).toFixed(0)} ms after a ${((ev.t - ev.exhaleStartT) / 1e6).toFixed(1)} s exhale`);
  $('guide').textContent = shutter.shots < MAX_SHOTS ? `Got it (${shutter.shots}/${MAX_SHOTS}). Again: in slowly, all the way out.` : 'That is six. Press Done.';
  if (shutter.shots >= MAX_SHOTS) setTimeout(finish, 1200);
}

async function countdownShot() {
  const btn = $('countdownBtn');
  btn.disabled = true;
  for (const n of ['3', '2', '1']) {
    $('guide').textContent = `Classic countdown: ${n}`;
    await new Promise((r) => setTimeout(r, 1000));
  }
  const t = nowUs();
  await new Promise((r) => setTimeout(r, 120)); // let the next photo candidate land in the ring
  const frame = ring.nearest(t, 200e3);
  if (frame) addShot(await frame.data, frame.t, 'countdown', '3-2-1 countdown (for comparison)');
  $('guide').textContent = 'Back to breathing: in slowly, all the way out.';
  btn.disabled = false;
}

function addShot(blob, t, kind, note) {
  const url = URL.createObjectURL(blob);
  shots.push({ url, t, kind, note });
  const f = document.createElement('figure');
  f.innerHTML = `<img alt="${kind} shot" src="${url}"><figcaption>${kind === 'exhale' ? 'exhale' : '3-2-1'}</figcaption>`;
  $('strip').prepend(f);
  const flash = $('flash');
  flash.classList.add('on');
  requestAnimationFrame(() => requestAnimationFrame(() => flash.classList.remove('on')));
}

function drawTrace() {
  if ($('booth').hidden) return;
  const c = $('trace');
  const g = c.getContext('2d');
  const W = c.width, H = c.height;
  const css = getComputedStyle(document.documentElement);
  g.clearRect(0, 0, W, H);
  if (trace.length > 1) {
    const t1 = trace[trace.length - 1].t, t0 = t1 - 20e6;
    let lo = Infinity, hi = -Infinity;
    for (const s of trace) { lo = Math.min(lo, s.v); hi = Math.max(hi, s.v); }
    const pad = (hi - lo) * 0.15 || 1;
    const x = (t) => ((t - t0) / 20e6) * W;
    const y = (v) => H - ((v - lo + pad) / (hi - lo + 2 * pad)) * H;
    g.strokeStyle = css.getPropertyValue('--muted'); g.lineWidth = 2; g.beginPath();
    trace.forEach((s, i) => (i ? g.lineTo(x(s.t), y(s.v)) : g.moveTo(x(s.t), y(s.v))));
    g.stroke();
    for (const m of marks) {
      if (m.t < t0) continue;
      const near = trace.reduce((a, s) => (Math.abs(s.t - m.t) < Math.abs(a.t - m.t) ? s : a), trace[0]);
      g.beginPath(); g.arc(x(m.t), y(near.v), 6, 0, Math.PI * 2);
      g.lineWidth = 2; g.strokeStyle = css.getPropertyValue('--shot');
      if (m.taken) { g.fillStyle = css.getPropertyValue('--shot'); g.fill(); }
      g.stroke();
    }
  } else {
    g.fillStyle = css.getPropertyValue('--muted'); g.font = '15px sans-serif';
    g.fillText('Waiting for the breathing trace (can take up to 30 s)', 14, H / 2);
  }
  requestAnimationFrame(drawTrace);
}

function finish() {
  if ($('booth').hidden) return;
  clearInterval(pumpTimer);
  clearInterval(simTimer);
  if (ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify({ type: 'stop' })); ws.close(); }
  stream?.getTracks().forEach((tr) => tr.stop());
  $('video').srcObject = null;
  $('camBadge').hidden = true;
  $('booth').hidden = true;
  $('review').hidden = false;
  const grid = $('grid');
  if (!shots.length) grid.innerHTML = '<p>No shots this time.</p>';
  for (const [i, s] of shots.entries()) {
    const f = document.createElement('figure');
    f.innerHTML = `<img alt="shot ${i + 1}" src="${s.url}"><figcaption><span>${s.note}</span><a download="outbreath-${i + 1}-${s.kind}.jpg" href="${s.url}">Download</a></figcaption>`;
    grid.append(f);
  }
}
