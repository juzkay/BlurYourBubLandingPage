# Video blur lag/miss — session handoff

## The bug being chased
On the **true 4K60 source video** (`IMG_1247.mov`, ~59.7MB, 3840x2160, ~57fps, portrait,
HEVC), the face blur in the video editor visibly does not match the person's real position —
described as "blur is behind the face" / "missing face" during a stretch the user originally
pinned to **0:03–0:06**. A **manually pre-downscaled 720p copy of the same footage works
correctly** in our app (this was the key clue that broke the case open — see below).

Stack: zero-build vanilla JS/ESM, no Node/npm. YuNet (ONNX, onnxruntime-web/WebGPU) for face
detection, custom `FaceTracker` (`app/js/core/tracker.js`), WebCodecs decode/encode for video,
WebGL blur renderer. Core files:
- `app/js/video/pipeline.js` — `analyzeVideo`, `exportVideo`, `transcodeForAnalysis` (new)
- `app/js/core/tracker.js` — `FaceTracker`, OneEuro smoothing config
- `app/js/core/keyframes.js` — `resolveAt` (interpolation), `confidenceTrack`
- `app/js/ui/app.js` — orchestration, `paintVideoFrame`, scrub bar
- `app/js/ui/editor.js` — `RegionEditor` (draggable overlay circles)

## What's confirmed FIXED this session (keep these)

1. **Resize/drag runaway scale** — `editor.js` `_applyBox`: `region.nudge`/`region.sizeScale`
   were being compounded (`+=`/`*=` off their own current value) instead of measured from a
   value captured once at drag start. Under a burst of queued pointermove events (e.g. when
   rendering lagged) this made a region balloon to a massive size almost instantly. Fixed —
   confirmed by the user ("resizing is way better") after a hard refresh.

2. **No cache-busting on this static site** — was causing repeated "still broken" reports
   because the browser was serving stale JS. User must **hard refresh / incognito** to pick up
   any change. (Not yet fixed with actual versioned URLs — worth doing before shipping so real
   users don't get stuck on stale code after a future deploy.)

3. **Pointermove flood / DOM re-query per event** in `editor.js` — drag handling now
   coalesces to one update per animation frame (`requestAnimationFrame`) instead of running full
   box math + `querySelector` on every raw pointer event; DOM nodes are now cached in a
   `Map` (`this._els`) instead of re-queried via `querySelector` every `layout()` call.

4. **Stale overlay position during drag (video only)** — `editor.js` `boxOf()`: for tracked
   (video) regions, the overlay circle's position came from a cached snapshot (`this.resolved`)
   that's only refreshed by the video paint loop. A resize/drag doesn't trigger that loop, so the
   overlay sat frozen mid-drag then snapped on the next unrelated repaint. Fixed: `boxOf()` now
   calls `resolveAt(region, this.currentTime)` live for any region with keyframes.

5. **OneEuro smoothing `beta`/`dCutoff` inert at this app's coordinate scale** —
   `tracker.js` `DEFAULTS.smoothing`. `beta` is supposed to make the filter shed lag on fast
   motion, but boxes are normalized 0–1 and velocities here rarely exceed ~1–2/sec, so
   `beta * |dx|` never meaningfully raised the cutoff above `minCutoff`. Bumped `beta: 0.03 → 6`
   and `dCutoff: 1.0 → 3.0`. Verified via direct replay of this video's real tracked trajectory:
   lag at the fastest point dropped from ~3.9% of frame width to ~1.5%. Real, but turned out to
   be a small contributor next to what's below.

6. **`drawForDetection` canvas resize used browser's default (low) image-smoothing
   quality** — `pipeline.js`. Every other resize in the codebase (photo detector, YuNet's own
   internal resize) explicitly sets `imageSmoothingQuality = 'high'`; this one didn't. It's the
   single biggest downscale in the video pipeline (4K→1280). Fixed.

7. **`analyzeVideo` didn't normalize frame timestamps the way `exportVideo` already does**
   for clips with an edit-list offset (non-zero first-frame timestamp). Added the same
   `baseTimestamp` subtraction `exportVideo` uses. Small (~50ms for this file) but real.

8. **Scrub-bar premature repaint (async seek race)** — `app.js`, the `ui.scrub` `input`
   handler. Setting `video.currentTime` is asynchronous — the property reflects the new target
   instantly, but the actual decoded image takes real time to catch up, especially on a large 4K
   source. The handler was calling `paintVideoFrame()` immediately after setting `currentTime`,
   so it drew the *correct* (pure-math) blur position over the *stale* video frame for a beat —
   looks exactly like "blur ahead of / not matching the face." A correct `seeked` listener
   already existed elsewhere and was being undermined by this premature paint. Removed the
   premature repaint; `seeked` now drives it exclusively. **This is the last fix applied, and its
   effect is unverified by the user as of this handoff.**

## The big architectural change this session: `transcodeForAnalysis`

New function in `pipeline.js`, wired into `app.js`'s `openVideo()` before `analyzeVideo` is
called. **Original file is untouched for preview/export** — only detection's input changes.

Why: a raw 4K60 decode's motion blur is sharp/detailed because nothing has smoothed it; a
canvas resize (however high-quality) only averages *spatial* neighbours in one frame — it can't
do what a real encoder's motion-compensated prediction + deblocking do across *adjacent frames*.
This was validated by the user's own manually-made 720p export of the same footage tracking
correctly.

Current behavior: if source's long edge > 1280px, decode the whole file, bake in rotation (reuse
`BlurRenderer` with empty regions — same code path export already trusts for this), downscale to
1280px long edge at a generous bitrate (new `'analysis'` quality tier, 0.28 bpp — deliberately
much richer than any user-facing export quality, since this copy is never seen), re-encode via
WebCodecs `VideoEncoder` + `mp4-muxer`, return as a Blob. Frame rate is **left untouched at the
source's native rate** — see below for why.

**Two sub-experiments tried and reverted, with reasoning, in case someone is tempted to redo them:**
- Dropping to 30fps to match the working reference file's fps: made things *measurably worse*
  (a previously-clean stretch picked up 2 new prediction gaps out of 15 samples). More raw frames
  = more chances to catch a clean look at the face; don't do this.
- Bumping analysis bitrate from `standard` (~2.5Mbps) to match the reference's ~7.2Mbps: no
  measurable effect on tracking quality either way. Kept the higher bitrate anyway (it's free)
  but it wasn't the fix.

**Diagnostics added** — every fallback path and the success path now log to console
(`[BYB] transcodeForAnalysis: ...`) specifically because a silent fallback to analyzing the raw
4K file would be functionally invisible to the user (app keeps working, just loses the benefit).
Also `[BYB] video analysis` in `analyzeVideo` logs provider (webgpu/wasm), timing, frames
analyzed, achieved sample gap.

## Where this left off — CURRENT STATE, unresolved

1. User tested with devtools open and pasted console output showing
   `transcodeForAnalysis: ok` (3840→1280, 59.7MB→15.7MB — matches my own test exactly) and
   `video analysis` (`avgInferMs: 33`, `avgSampleGapMs: 121`, `framesAnalyzed: 69` — also matches
   my own test almost exactly). This **ruled out**: transcode silently failing, and the user's
   hardware being the bottleneck. Their pipeline is running identically to my verified-clean test
   run.

2. I mapped the *entire* clip's confidence track directly (not just the previously-checked
   window) and found the main face track is clean/continuous through 0:03–0:06 (confirmed
   precisely — `origin: 'detected'` throughout, no gaps). The "unsure" flag that *does* appear
   ~2.5–3.5s belongs to a **secondary region (mirror reflection, `t2`)**, not the main face —
   likely a red herring for the user's actual complaint. There's a genuine separate issue: **no
   tracking at all from ~6.84s to the end of the clip** (~1.5s of the tail is completely
   uncovered) — not yet investigated, not yet fixed.

3. Given the data was verified clean for the user's stated window, I went looking for a
   rendering-side bug instead of a tracking-side one, and found the scrub-bar async-seek race
   (fix #8 above). This is a real bug and a plausible fit for the symptom, but **it directly
   explains scrubbing specifically, not playback via the Play button** — those are different code
   paths (`ui.scrub input` handler vs. `requestVideoFrameCallback`-driven `startLoop`), and the
   Play-button path was not identified as having the same issue.

4. **Immediately after that fix, the user sent a new screenshot** showing a *different* run's
   result on the *same file*: **3 faces detected** (previously 2), and a **much larger "unsure"
   stretch** on the confidence bar (looked like roughly the back half of the clip) than the clean
   run I'd verified moments earlier. Same file, same code, meaningfully different outcome. This
   points at **real run-to-run non-determinism** — our frame sampling in `analyzeVideo` is gated
   by real wall-clock timing (`busy` flag + `targetInterval`, see `pipeline.js`), so which actual
   frames get analyzed can vary between runs depending on real-time inference performance
   (thermal state, GPU contention from a previous run in the same session, etc.). This is a
   separate, deeper architectural question from anything fixed above.

5. I asked the user two clarifying questions (scrubbing vs. pressing Play; whether the
   mismatch is still at 0:03–0:06 or has moved into the newly-rough later stretch) via
   `AskUserQuestion` — **the user rejected/cancelled that tool call** without answering, then
   asked for this handoff doc instead. **These questions are still open and are the most direct
   next step** for whoever picks this up.

## ROOT CAUSE FOUND — the playback path resolved the blur from the clock, not the frame

The open question at the top of the previous list ("scrubbing or the Play button?") was answered:
**the Play button.** That rules the scrub-bar fix (#8) out as the explanation and points straight at
`startLoop`'s `requestVideoFrameCallback` path, which had the same disease in mirror image.

`paintVideoFrame()` did this:

```js
const t = v.el.currentTime;
state.renderer.render(v.el, activeRegions(t));
```

`el.currentTime` is the **playback clock**, not the timestamp of the frame on screen. The clock keeps
advancing while a decoded frame is held up for display, so on a heavy source the decoder sits behind
it. `requestVideoFrameCallback` hands the callback `metadata.mediaTime` — the presentation timestamp
of the frame *just composited*, which is exactly the right number — and the code discarded it,
taking no arguments at all.

So the blur was resolved for a moment the picture had not reached: the region math is pure
arithmetic with nothing to wait on, the decode is not, and the gap between them grows with decode
cost. That is precisely why this appeared only on large/high-framerate video, never on photos (no
clock at all) and never on small clips (decode keeps up). It is the same class of bug as fix #8 —
blur and picture describing different instants — with the staleness on the other side.

**Fixed** in `app/js/ui/app.js`:
- `paintVideoFrame(atTime)` takes the true timestamp of the image being drawn; `currentTime` remains
  the fallback for paths where nothing better exists (paused repaint, a landed seek), where it is
  correct because a stationary picture and the clock agree.
- The rVFC step passes `metadata.mediaTime`.
- The `timeupdate` backstop now only fires once frame callbacks have actually gone quiet (250ms).
  It can only ever paint at clock time, so running it *alongside* healthy frame callbacks would
  have reintroduced the stale-frame blur several times a second while the real fix looked fine.

**Not yet verified by measurement, and here is why:** this environment's browser pane runs the page
at `visibilityState: 'hidden'`, and `requestVideoFrameCallback` does not fire at all for a hidden
page — measured directly: 0 rVFC callbacks vs 4 `timeupdate` events over 2s of confirmed playback
(`readyState` 4, `currentTime` advancing). That is the same tooling wall the previous session hit,
now with a concrete explanation. It also proves the `timeupdate` backstop is genuinely load-bearing
rather than belt-and-braces.

To quantify it on real footage, paste `tools/measure-frame-drift.js` into the devtools console on
`/app/` **before** opening a video, play a clip for ~5s, then run `__bybDrift()`. It wraps
`requestVideoFrameCallback` (the video element is never added to the DOM — it is only a texture
source — so there is nothing to select) and reports how many whole frames the blur was drawn ahead
of the picture. Near 0 means this was never the problem; 1 or more means it was.

## What's actually left to do, in priority order

1. **Get the answer to "scrubbing vs. Play button, and where exactly."** This determines
   whether the scrub-bar fix (already shipped) is even relevant to what the user is doing, or
   whether the Play-button/`requestVideoFrameCallback` path has its own separate bug still to
   find.

2. **Investigate the run-to-run non-determinism.** Same file, same code, different tracking
   quality between runs. Suspect: `analyzeVideo`'s sample selection depends on real elapsed
   wall-clock time between detections (`busy` gate), so which specific frames get analyzed is not
   fixed — a slower or contended run samples a different, possibly worse, set of frames. Worth
   checking whether two consecutive analysis passes in one session (as the user's last screenshot
   showed — two `[BYB] video analysis` logs back to back) causes GPU/inference contention that
   degrades the second run specifically. If so, either warn against back-to-back re-scans, or
   make sampling less sensitive to real-time performance variance (e.g., some kind of adaptive
   retry/consistency pass), though the latter is a bigger undertaking.

3. **Investigate the confirmed-but-unaddressed tail gap** (~6.84s to end of an ~8.4s clip:
   zero tracking at all). Check whether the person genuinely leaves frame/becomes undetectable
   there (in which case current behavior — showing no blur — is arguably correct and not a bug),
   or whether it's a real miss.

4. **If the scrub/Play distinction points at Play-button playback still being wrong**, re-open
   the render-loop investigation: `paintVideoFrame` → `state.renderer.render(v.el,
   activeRegions(t))` — check whether `texImage2D` sourcing from a *live, actively-playing*
   `<video>` element can itself lag behind `v.el.currentTime` under load (this was theorized but
   never conclusively tested — my own browser-automation environment could not reliably verify
   video playback/seeking behavior throughout this entire session, which is itself worth noting
   if picking this back up: expect to fight the same tooling limitations).

5. **Ship hygiene:**
   - ~~No cache-busting on script URLs~~ — **DONE**, see `tools/stamp-version.py` and
     `PROJECT-STATUS.md`. Note this also retires the "hard refresh before believing any test
     result" caveat for deployed builds, though local dev still serves unstamped files.
   - `"Scan again"` button (`rescanBtn` in `app.js`) only handles photo mode — does nothing in
     video mode. Minor, unrelated to the above, but a real gap if a user expects it to work.
     **Still outstanding.**

## How to reproduce/test quickly (for whoever continues this)

- Test file used throughout: `/Users/justin/Downloads/IMG_1247.mov` (the user's own real 4K
  clip — has not been shared elsewhere, treat as their private footage).
- Fastest verification loop discovered this session: **don't fight the UI file-input** (it was
  flaky/hung repeatedly in browser automation in this environment) — instead open `/app/` in a
  browser, then in devtools console:
  ```js
  const { transcodeForAnalysis, analyzeVideo } = await import('/app/js/video/pipeline.js?v=' + Date.now());
  const resp = await fetch('/app/<file-copied-into-app-dir>.mov'); // copy the test file into app/ first
  const blob = await resp.blob();
  const transcoded = await transcodeForAnalysis(blob, {});
  const result = await analyzeVideo(transcoded, {});
  // inspect result.regions[i].keyframes for origin: 'detected' | 'predicted', center, size, time
  ```
  This bypasses the UI entirely and gives direct access to the actual tracked keyframe data —
  much faster and more reliable than trying to visually verify rendered playback in automation.
- Local dev server: a Python `http.server` was already running on port 8788 for the whole
  session (`http://127.0.0.1:8788/`), serving this repo directory directly. No build step.
- Remember to delete any test files copied into `app/` afterward — several were used and cleaned
  up (`_debugtest*.mov`, `_verify*.mov`, etc.) but check `app/` isn't left with stray copies of
  the user's private video before committing/shipping.
