# Outbreath

A webcam headshot booth with no countdown. It reads your chest breathing trace with the
[Presage SmartSpectra SDK](https://presagetech.com/docs/smartspectra-sdk) and takes the picture at the end of each
exhale, when people tend to stop holding their face and shoulders.

Built for the DEV Presage SmartSpectra SDK Challenge (Round Two). Written with AI coding tools (Claude Code).

## How it works

```
 browser tab (127.0.0.1)                         Node process (127.0.0.1)
 ┌─────────────────────────────┐   frames      ┌──────────────────────────────┐
 │ getUserMedia camera          │──────────────▶│ SmartSpectra SDK             │
 │  every frame: stamp time t,  │  640px RGBA   │  useCustomInput + sendFrame  │
 │  send it for measurement     │  + time t     │  (our timestamps)            │
 │  every 3rd frame: keep a     │               │                              │
 │  full-size JPEG in memory    │◀──────────────│ chest trace samples (t, v),  │
 │  (8 s ring)                  │  JSON         │ breathing rate, validation   │
 │                              │               └──────────────────────────────┘
 │ exhale detector finds the    │
 │ trough at time t, checks you │
 │ were still (validation = OK),│
 │ picks the kept frame nearest │
 │ t + 150 ms  ──▶ photo        │
 └─────────────────────────────┘
```

The trace arrives later than the frame it describes, so the shutter reaches back in time: frames carry the same
capture timestamps the SDK uses, and the booth keeps the last 8 seconds of full-size frames in memory. When the trace
shows an exhale has ended, it picks the frame from that moment, not the frame on screen now. If the trace clock and
the frame clock ever disagree by more than 10 seconds, the booth says so and stops taking photos.

Files:

* `public/exhale.js`: the exhale detector (hysteresis on the trace, an adaptive amplitude floor so noise is not read
  as breathing), the stillness check, the frame ring and the shutter. Pure functions, shared by the page and tests.
* `src/bridge.js`: the SmartSpectra session (custom input, breathing metrics only, telemetry off unless the user
  opts in) and a labelled simulation source.
* `server.js`: static page plus a local WebSocket. Binds to 127.0.0.1 and refuses other origins. With
  `OUTBREATH_PASS` set it runs in hosted mode for one remote tester behind a tunnel: the link must carry the
  passphrase (`#k=...`), frames travel as JPEG, one session at a time, 10 minutes each.
* `src/bridge.js` also works around two SDK behaviours seen under load: `sendFrame()` runs on a worker thread (the
  synchronous call can deadlock with the SDK's own callbacks), and a stall longer than the SDK's 2 s frame-gap limit
  is closed on the SDK clock and mapped back, so the session survives.
* `tools/smoke-file.js`: runs a recorded clip through the real SDK and reports the trace and the exhale ends found.
* `tools/check-key.js`: checks the API key and the custom-input path with blank frames (no camera, no face).

## Run it

Needs Node 20+ and macOS Apple Silicon, Linux x64/arm64 or Windows x64 (the SDK's supported platforms).

```bash
git clone https://github.com/hoa-git/outbreath && cd outbreath
npm install
export SMARTSPECTRA_API_KEY=...   # free key from https://physiology.presagetech.com (Register, then copy it from the dashboard)
npm run check-key                  # optional: 8 s of blank frames through the real SDK, no camera; expect "ok": true
npm start                          # open http://127.0.0.1:5177 in Chrome
```

The free tier includes 100 credits (1 credit = 30 s of measurement, about 50 minutes). `check-key` uses less than one.

If something is wrong with the framing (no face, too dark, too close), the message on the video says so until the
trace appears. Sit about an arm's length from the camera with your face, shoulders and chest in frame and decent light. The trace needs up
to about 30 seconds to appear. Then breathe in slowly and let it all out; each exhale end becomes a photo (six per
session). "3-2-1 shot" takes one ordinary countdown photo for comparison. If the dots land on the tops of your breaths
instead of the bottoms, press "Flip breath direction".

Without a key or camera:

```bash
npm run sim    # simulated breathing and a drawn placeholder sitter; the page says SIMULATED
npm test       # 15 tests: detector, stillness, frame ring, shutter, server end to end (sim), origin check, hosted gate, gap clock, page guards
```

Real SDK check on a recorded clip (30 to 60 s, face, shoulders and chest, good light):

```bash
SMARTSPECTRA_API_KEY=... npm run smoke face.mp4
```

## Privacy and data handling

* Camera only after an explicit checkbox and the browser's own permission prompt. No microphone.
* Frames go from the tab to the local Node process and into the SDK. Outbreath writes no frames to disk.
* The SDK authenticates with Presage and processes the measurement through Presage's service (it has no offline mode).
  Telemetry is off by default; when the user turns it on, the SDK sends session summaries that Presage says contain
  no raw frames and no measured vitals, but that can be linked to the account and device
  ([Presage telemetry docs](https://presagetech.com/docs/smartspectra-sdk/telemetry-and-privacy)).
* Photos stay in the tab's memory until the user presses Download. Closing or resetting the tab deletes them.
* Only the breathing bundle is requested (chest and abdomen trace, breathing rate). It is used as a shutter only:
  Outbreath shows no health readings and makes no health claims.

## Screenshots

* `1-consent-sim.png`, `2-booth-sim.png`, `3-review-sim.png`: the **simulated** mode (drawn placeholder sitter,
  synthetic trace). They show the UI flow only; they are not SmartSpectra output.
* `4-real-sdk-no-face.png`: the real SDK with Chrome's fake test-pattern camera. SmartSpectra is running and reports
  "No face found", so no trace appears. It shows the live wiring and the framing guidance, not a measurement.

## Credits and license

MIT for this code. The SmartSpectra SDK is Presage's, under its own license, installed from npm.
