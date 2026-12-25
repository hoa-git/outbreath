// Pure logic shared by the browser app and the Node tests. No DOM, no SDK.
// Times are microseconds on one clock: the capture timestamps the page stamps on every frame it
// sends to SmartSpectra, which the SDK carries through to its breathing trace samples.

// Finds the end of each exhale in a chest breathing trace (a trough after a big enough fall),
// using hysteresis so small wiggles and noise do not count as breaths.
export function createExhaleDetector({
  invert = false, // set true if inhaling makes the trace go down on your setup
  minSwingFrac = 0.35, // a breath must swing at least this share of the recent range
  confirmFrac = 0.12, // how far the trace must climb back before a trough counts
  rangeWindowUs = 20e6,
  minHistoryUs = 4e6,
  minGapUs = 2e6,
  floorFrac = 0.4, // ...and at least this share of the typical recent breath, so that when the signal
  floorDecayUs = 30e6, // goes flat, noise cannot pass as breathing. The floor fades if no breath is seen.
} = {}) {
  const hist = []; // {t, x}
  let mode = 'peak'; // looking for the top of an inhale first
  let ext = null; // current extreme candidate {t, x}
  let lastPeak = null;
  let lastEmitT = -Infinity;
  let lastT = -Infinity;
  const falls = []; // depth of the last accepted breaths

  function floorAt(t) {
    if (!falls.length) return 0;
    const sorted = [...falls].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    return floorFrac * median * Math.exp(-Math.max(0, t - lastEmitT) / floorDecayUs);
  }

  function range(now) {
    let lo = Infinity, hi = -Infinity;
    for (let i = hist.length - 1; i >= 0 && hist[i].t >= now - rangeWindowUs; i--) {
      if (hist[i].x < lo) lo = hist[i].x;
      if (hist[i].x > hi) hi = hist[i].x;
    }
    return hi - lo;
  }

  function push(samples) {
    const events = [];
    for (const s of samples) {
      if (!(s.t > lastT) || !Number.isFinite(s.v)) continue; // drop repeats and out-of-order samples
      lastT = s.t;
      const x = invert ? -s.v : s.v;
      hist.push({ t: s.t, x });
      while (hist.length && hist[0].t < s.t - rangeWindowUs) hist.shift();
      const r = range(s.t);
      if (!(r > 0)) { ext = { t: s.t, x }; continue; }
      const swing = minSwingFrac * r;
      const confirm = confirmFrac * r;
      if (!ext) ext = { t: s.t, x };

      if (mode === 'peak') {
        if (x >= ext.x) ext = { t: s.t, x };
        else if (ext.x - x >= confirm) {
          lastPeak = ext;
          mode = 'trough';
          ext = { t: s.t, x };
        }
      } else {
        if (x <= ext.x) ext = { t: s.t, x };
        else if (x - ext.x >= confirm) {
          const fall = lastPeak ? lastPeak.x - ext.x : 0;
          const enoughHistory = hist[hist.length - 1].t - hist[0].t >= minHistoryUs;
          if (lastPeak && fall >= swing && fall >= floorAt(ext.t) && enoughHistory && ext.t - lastEmitT >= minGapUs) {
            events.push({ type: 'exhale_end', t: ext.t, exhaleStartT: lastPeak.t, depth: fall / r });
            lastEmitT = ext.t;
            falls.push(fall);
            if (falls.length > 5) falls.shift();
          }
          mode = 'peak';
          ext = { t: s.t, x };
        }
      }
    }
    return events;
  }

  return { push, get history() { return hist.slice(); } };
}

// SmartSpectra validation codes (ValidationCode.kOk === 0). Most others (motion, face lost, too dark...) mean the
// frame is not a good portrait moment. Code 7 (kChestNotVisible) is framing advice: the SDK can keep reporting it
// while it delivers a usable breathing trace, and it says nothing about the face or movement, so it never blocks a photo.
const PHOTO_OK = new Set([0, 7]);
// The SDK may report a code only when it changes, so the code in force at `fromT` counts too.
export function createStillnessLog() {
  const log = []; // {t, code}, in arrival order
  return {
    report(code, t) {
      log.push({ t, code });
      while (log.length > 1000) log.shift();
    },
    // The first code that spoils a photo between fromT and toT: 0 if none, null if nothing was reported yet.
    blockerBetween(fromT, toT) {
      let atStart = null;
      let during = 0;
      for (const e of log) {
        if (e.t <= fromT) atStart = e.code;
        else if (e.t <= toT && !during && !PHOTO_OK.has(e.code)) during = e.code;
      }
      if (atStart === null) return during || null;
      return PHOTO_OK.has(atStart) ? during : atStart;
    },
    stillBetween(fromT, toT) { return this.blockerBetween(fromT, toT) === 0; },
    get lastCode() { return log.length ? log[log.length - 1].code : null; },
  };
}

// Frames are kept for a few seconds so the shutter can reach back to the exact moment the trace
// says the exhale ended, however late the trace arrives.
export function createFrameRing(maxAgeUs = 8e6) {
  const frames = []; // {t, data}
  return {
    add(t, data) {
      frames.push({ t, data });
      while (frames.length && frames[0].t < t - maxAgeUs) frames.shift();
    },
    nearest(t, maxDeltaUs = 150e3) {
      let best = null;
      for (const f of frames) if (!best || Math.abs(f.t - t) < Math.abs(best.t - t)) best = f;
      return best && Math.abs(best.t - t) <= maxDeltaUs ? best : null;
    },
    get size() { return frames.length; },
    get oldest() { return frames[0]?.t ?? null; },
  };
}

// Decides which detected exhale ends become photos.
export function createShutter({ maxShots = 6, pauseOffsetUs = 150e3, stillMarginUs = 300e3 } = {}) {
  let shots = 0;
  return {
    consider(ev, stillness, ring) {
      if (shots >= maxShots) return { take: false, reason: 'done' };
      const code = stillness.blockerBetween(ev.exhaleStartT, ev.t + stillMarginUs);
      if (code !== 0) return { take: false, reason: code === 12 ? 'moved' : 'framing', code };
      const frame = ring.nearest(ev.t + pauseOffsetUs);
      if (!frame) return { take: false, reason: 'frame_gone' };
      shots++;
      return { take: true, frame, shotNumber: shots };
    },
    get shots() { return shots; },
    reset() { shots = 0; },
  };
}
