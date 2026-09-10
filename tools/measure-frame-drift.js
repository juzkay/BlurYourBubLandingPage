/**
 * Measures how far the playback clock runs ahead of the picture.
 *
 * Paste this into the devtools console on /app/ *before* opening a video, then load a clip and
 * press Play for a few seconds. `__bybDrift()` prints the report.
 *
 * What it measures: at the moment each decoded frame is handed to the page, it compares
 * `video.currentTime` (the playback clock — what the old code resolved the blur from) against
 * `metadata.mediaTime` (the presentation timestamp of the frame actually being shown). The
 * difference between those two is the error, in milliseconds, that put the blur somewhere the
 * picture had not reached yet.
 *
 * This works by wrapping `requestVideoFrameCallback` rather than by reaching into the app, because
 * the video element is deliberately never added to the page — it exists only as a texture source
 * for the WebGL renderer, so there is nothing to select.
 *
 * Nothing here is loaded by the app; it is a hand-run diagnostic and is not shipped.
 */
(() => {
  const proto = HTMLVideoElement.prototype;
  if (proto.__bybPatched) { console.log('[BYB drift] already installed'); return; }

  const samples = [];
  const original = proto.requestVideoFrameCallback;

  proto.requestVideoFrameCallback = function (cb) {
    return original.call(this, (now, metadata) => {
      if (!this.paused && Number.isFinite(metadata?.mediaTime)) {
        samples.push({ clock: this.currentTime, frame: metadata.mediaTime });
      }
      return cb(now, metadata);
    });
  };
  proto.__bybPatched = true;

  const pct = (arr, p) => arr[Math.min(arr.length - 1, Math.floor(arr.length * p))];

  window.__bybDrift = () => {
    if (samples.length < 10) {
      console.log(`[BYB drift] only ${samples.length} frames seen — play the clip for a few seconds first.`);
      return;
    }
    const drift = samples.map((s) => (s.clock - s.frame) * 1000);
    const sorted = [...drift].sort((a, b) => a - b);
    // Frame-to-frame spacing of the presented frames, which gives the source's real rate.
    const gaps = samples.slice(1)
      .map((s, i) => (s.frame - samples[i].frame) * 1000)
      .filter((g) => g > 0.1 && g < 1000);
    const meanGap = gaps.reduce((a, b) => a + b, 0) / (gaps.length || 1);
    const mean = drift.reduce((a, b) => a + b, 0) / drift.length;

    console.log('[BYB drift]', {
      frames: samples.length,
      sourceFps: +(1000 / meanGap).toFixed(1),
      driftMs: {
        mean: +mean.toFixed(1),
        median: +pct(sorted, 0.5).toFixed(1),
        p95: +pct(sorted, 0.95).toFixed(1),
        max: +Math.max(...drift).toFixed(1),
      },
      framesBehind: +(mean / meanGap).toFixed(2),
    });
    console.log(
      '[BYB drift] "framesBehind" is how many whole frames the blur was drawn ahead of the picture\n' +
      '            before the fix. Near 0 means the clock and the decoder were in step and this was\n' +
      '            never your problem; 1 or more means it was.',
    );
  };

  window.__bybDriftReset = () => { samples.length = 0; console.log('[BYB drift] cleared'); };
  console.log('[BYB drift] installed — load a video, press Play for ~5s, then run __bybDrift()');
})();
