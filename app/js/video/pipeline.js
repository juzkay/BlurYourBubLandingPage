/**
 * Video: analyse, then export. Both phases decode the file from scratch.
 *
 * Decoding twice looks wasteful and is in fact the whole memory strategy — the same reasoning as
 * `BulkPhotoJob` on iOS. A minute of 1080p is ~1800 frames; holding them to avoid a second decode
 * would need several gigabytes and would be killed by the browser long before export. Decoding is
 * hardware-accelerated and cheap; RAM is the scarce resource, so frames are detected or drawn and
 * closed immediately, and nothing but the tracked boxes survives between the phases.
 */

import { openMP4, rotationFromMatrix } from './demux.js';
import { YuNetDetector } from '../detect/yunet.js';
import { FaceTracker, backfillRegions } from '../core/tracker.js';
import { BlurRenderer } from '../render/blurRenderer.js';
import { resolveAt } from '../core/keyframes.js';
import { Muxer, ArrayBufferTarget } from '../../vendor/mp4/mp4-muxer.mjs';

/**
 * Yields to the event loop without going through `setTimeout`.
 *
 * Browsers clamp `setTimeout` to roughly one second in a background tab. A scan built on it
 * therefore slows to a crawl the moment the user switches tabs — which is exactly what someone
 * does while waiting for a long video. A MessageChannel message is not clamped that way, so the
 * scan keeps its pace whether or not anyone is watching it.
 */
function yieldToBrowser() {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => { ch.port1.close(); resolve(); };
    ch.port2.postMessage(0);
  });
}

export function isWebCodecsSupported() {
  return typeof VideoDecoder !== 'undefined' && typeof VideoEncoder !== 'undefined';
}

/**
 * Longest edge frames are detected at. Boxes are normalized, so nothing downstream can tell the
 * difference, and this is what stops peak memory scaling with the camera's recording quality.
 *
 * 1280 rather than 640, matching the iOS engine's `trackingMaxEdge`. At 640 a face occupying 5% of
 * a frame is 32px, which the detector resizes to about six pixels — invisible. Halving the working
 * edge quietly halves the size of the smallest face that can ever be tracked.
 */
const DETECT_MAX_EDGE = 1280;

/**
 * How many frames are actually run through detection, regardless of how long the clip is.
 *
 * Detection is now the dominant cost — a good detector is roughly twenty times more expensive per
 * frame than the weak one it replaced — so scanning every frame of a two-minute clip would take
 * longer than most people will wait. Sampling a fixed budget of frames spread across the video
 * makes scan time depend on the *budget* rather than on the clip's length, which is what stops a
 * long video from being unusable.
 *
 * The gaps are exactly what the tracker's prediction and reacquisition states already exist to
 * cover: between samples a track keeps moving on its last known velocity, and the next sample
 * either confirms it or reacquires it.
 */
const DETECTION_BUDGET = 160;

/**
 * Longest gap allowed between detected frames, in seconds.
 *
 * The budget alone is not a safe way to choose a stride. On a three-minute 60fps clip it worked out
 * at every 69th frame — 1.15 seconds apart — and association simply cannot hold across that: a
 * subject moves far enough between looks that the next detection reads as a different person, so
 * one man sitting at a desk came back as four overlapping tracks. Time between samples is the thing
 * tracking actually cares about, so it is capped directly and the budget is allowed to stretch.
 */
const MAX_SAMPLE_SECONDS = 0.4;

/**
 * Score below which a detection is recorded but never allowed to start a track of its own.
 *
 * These are kept purely so `backfillRegions` can look for corroboration afterwards: a weak
 * detection sitting where a confident track begins is evidence, while the same detection alone is
 * noise. Feeding them to the tracker directly would spawn a track per piece of patterned
 * background.
 */
const WEAK_SCORE = 0.12;
/** Score a detection needs to take part in tracking on its own account. */
const STRONG_SCORE = 0.3;
/** Weak detections retained per sampled frame, best first. */
const WEAK_PER_FRAME = 8;

class FrameRotator {
  constructor(rotation) {
    this.rotation = rotation;
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d');
  }
  /** @param {VideoFrame} frame */
  apply(frame) {
    const w = frame.displayWidth, h = frame.displayHeight;
    const swap = this.rotation === 90 || this.rotation === 270;
    this.canvas.width = swap ? h : w;
    this.canvas.height = swap ? w : h;
    const ctx = this.ctx;
    ctx.save();
    ctx.translate(this.canvas.width / 2, this.canvas.height / 2);
    ctx.rotate((this.rotation * Math.PI) / 180);
    ctx.drawImage(frame, -w / 2, -h / 2, w, h);
    ctx.restore();
    return this.canvas;
  }
}

/**
 * Draws a decoded frame into `scratch`, upright and already scaled to detection size.
 * @param {VideoFrame} frame @param {number} rotation degrees @param {HTMLCanvasElement} scratch
 */
function drawForDetection(frame, rotation, scratch, ctx, maxEdge) {
  const fw = frame.displayWidth, fh = frame.displayHeight;
  const swap = rotation === 90 || rotation === 270;
  const outW = swap ? fh : fw, outH = swap ? fw : fh;
  const scale = Math.min(1, maxEdge / Math.max(outW, outH));
  const w = Math.max(2, Math.round(outW * scale));
  const h = Math.max(2, Math.round(outH * scale));
  if (scratch.width !== w || scratch.height !== h) { scratch.width = w; scratch.height = h; }

  ctx.save();
  // Canvas 2D defaults this to its lowest quality setting. For a still image editor that is barely
  // visible; here it is the single biggest downscale in the whole detection path — often 4K down to
  // 1280, a bigger reduction than anything YuNet's own internal resize does — and the low-quality
  // default resamples it by roughly dropping pixels rather than averaging them. That sharpens exactly
  // the kind of harsh, aliased edges motion blur already produces on a fast-moving face, which is the
  // opposite of what detection needs from this step.
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.translate(w / 2, h / 2);
  if (rotation) ctx.rotate((rotation * Math.PI) / 180);
  ctx.drawImage(frame, -(fw * scale) / 2, -(fh * scale) / 2, fw * scale, fh * scale);
  ctx.restore();
}

function decoderConfig(video) {
  return {
    codec: video.codec,
    codedWidth: video.width,
    codedHeight: video.height,
    description: video.description,
    hardwareAcceleration: 'prefer-hardware',
    optimizeForLatency: false,
  };
}

/** Longest edge a transcoded analysis copy is allowed to keep. */
const TRANSCODE_MAX_EDGE = 1280;

/**
 * Re-encodes the source through a real video encoder before analysis, at a size a phone's own
 * "1080p"/"720p" recording modes would produce.
 *
 * The detector was never the problem. A 4K60 source decodes to individual frames whose motion blur
 * is sharp and highly detailed — precisely because nothing has smoothed it — and a canvas resize,
 * however high-quality its resampling, only ever averages *spatial* neighbours within one frame. It
 * cannot do what a real encoder's motion-compensated prediction and deblocking do, which is use
 * *adjacent frames* to reconstruct what a moving subject actually looked like. A phone recording
 * natively at a lower resolution benefits from exactly that processing at capture time; feeding this
 * pipeline a raw 4K decode and resizing it per-frame does not reproduce it after the fact. Concretely:
 * the same clip, downscaled to 720p and handed to this app, tracked a fast-moving face perfectly.
 * The untouched 4K original — even after fixing this file's own resampling quality — did not.
 *
 * Rotation is baked into the pixels here (via `BlurRenderer` with no regions, which already does
 * exactly this for export) rather than carried as container metadata, so the copy this returns has
 * an identity rotation and `analyzeVideo` needs no special-casing to consume it.
 *
 * Already-small sources are returned untouched — there is nothing here for a phone's own 720p
 * export to gain from another lossy re-encode.
 *
 * @param {File|Blob} file
 * @param {{onProgress?: (p:number)=>void, signal?: AbortSignal}} opts
 * @returns {Promise<File|Blob>}
 */
export async function transcodeForAnalysis(file, { onProgress, signal } = {}) {
  const { video, readSamples } = await openMP4(file);
  const rotation = rotationFromMatrix(video.matrix);
  const swap = rotation === 90 || rotation === 270;
  const outW = (swap ? video.height : video.width) & ~1;
  const outH = (swap ? video.width : video.height) & ~1;
  /**
   * Frame rate is left exactly as the source has it.
   *
   * Tried dropping to 30fps to match a working reference export, on the theory that it wasn't just
   * resolution doing the work. Measured directly against this file's own tracking data, that made
   * things worse, not better: a stretch that tracked with zero prediction gaps at the source's native
   * ~57fps picked up two once decimated to 30. More raw frames simply means more chances for the
   * detector to catch a face cleanly somewhere nearby in time, and throwing frames away to match a
   * reference's incidental export setting spent that back for no measured benefit. Resolution is the
   * one variable that has held up under direct comparison every time it's been tested.
   */
  const fps = Math.max(1, Math.round(video.fps || 30));

  if (Math.max(outW, outH) <= TRANSCODE_MAX_EDGE) {
    console.info('[BYB] transcodeForAnalysis: source already <= 1280px, skipped', { outW, outH });
    return file;
  }

  const scale = TRANSCODE_MAX_EDGE / Math.max(outW, outH);
  const wantW = Math.max(2, Math.round(outW * scale) & ~1);
  const wantH = Math.max(2, Math.round(outH * scale) & ~1);

  const picked = await findEncoderConfig(wantW, wantH, fps, 'analysis');
  if (!picked) {
    // Every fallback path here is logged loudly rather than silently, on purpose: a fallback to the
    // original 4K file for analysis is functionally invisible to the user — the app keeps working,
    // it just quietly stops getting the benefit this function exists for, which looks from the
    // outside identical to the fix never having shipped at all.
    console.warn('[BYB] transcodeForAnalysis: no encoder config accepted, falling back to source', { wantW, wantH, fps });
    return file;
  }
  const encW = picked.width, encH = picked.height;

  const renderer = new BlurRenderer();
  const scaleCanvas = document.createElement('canvas');
  scaleCanvas.width = encW; scaleCanvas.height = encH;
  const scaleCtx = scaleCanvas.getContext('2d');
  scaleCtx.imageSmoothingEnabled = true;
  scaleCtx.imageSmoothingQuality = 'high';

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    fastStart: 'in-memory',
    video: { codec: 'avc', width: encW, height: encH, frameRate: fps },
  });

  let failure = null;
  let sawDecoderConfig = false;
  const encoder = new VideoEncoder({
    error: (e) => { failure = e; },
    output: (chunk, meta) => {
      try {
        muxer.addVideoChunk(chunk, meta);
        if (meta?.decoderConfig) sawDecoderConfig = true;
      } catch (err) {
        failure = failure || err;
      }
    },
  });
  encoder.configure(picked.config);

  let encoded = 0;
  const total = video.nbSamples || 0;
  let baseTimestamp = null;

  const decoder = new VideoDecoder({
    error: (e) => { failure = e; },
    output: (frame) => {
      try {
        if (signal?.aborted || failure) return;
        if (baseTimestamp === null) baseTimestamp = frame.timestamp;

        // `renderer.render` with no regions still bakes in rotation exactly as export does — reused
        // rather than reimplemented so this copy's orientation can never drift from export's.
        const upright = renderer.render(frame, [], rotation);
        scaleCtx.drawImage(upright, 0, 0, encW, encH);

        const outFrame = new VideoFrame(scaleCanvas, {
          timestamp: Math.max(0, frame.timestamp - baseTimestamp),
          duration: Math.round(1e6 / fps),
        });
        encoder.encode(outFrame, { keyFrame: encoded % (fps * 2) === 0 });
        outFrame.close();
        encoded++;
        if (onProgress && total) onProgress(Math.min(1, encoded / total));
      } catch (err) {
        failure = failure || err;
      } finally {
        frame.close();
      }
    },
  });
  decoder.configure(decoderConfig(video));

  const samples = [];
  await readSamples((s) => samples.push(s), null);

  for (let i = 0; i < samples.length; i++) {
    if (signal?.aborted || failure) break;
    const s = samples[i];
    decoder.decode(new EncodedVideoChunk({
      type: s.is_sync ? 'key' : 'delta',
      timestamp: (s.cts / s.timescale) * 1e6,
      duration: (s.duration / s.timescale) * 1e6,
      data: s.data,
    }));
    while (!failure && !signal?.aborted && (decoder.decodeQueueSize > 2 || encoder.encodeQueueSize > 4)) {
      await yieldToBrowser();
    }
  }

  const safeFlush = async (codec) => {
    if (codec.state !== 'configured') return;
    try { await codec.flush(); } catch (err) { failure = failure || err; }
  };
  await safeFlush(decoder);
  if (decoder.state !== 'closed') decoder.close();
  await safeFlush(encoder);
  if (encoder.state !== 'closed') encoder.close();
  renderer.dispose();

  // A failed transcode falls back to the original file rather than failing the whole upload — a
  // slightly worse tracking pass on the real source beats no pass at all.
  if (failure || (signal?.aborted) || encoded === 0 || !sawDecoderConfig) {
    console.warn('[BYB] transcodeForAnalysis: encode failed, falling back to source', {
      failure: failure?.message, aborted: !!signal?.aborted, encoded, sawDecoderConfig,
    });
    return file;
  }

  let out;
  try {
    muxer.finalize();
    out = new Blob([target.buffer], { type: 'video/mp4' });
  } catch (err) {
    console.warn('[BYB] transcodeForAnalysis: mux failed, falling back to source', err?.message);
    return file;
  }
  console.info('[BYB] transcodeForAnalysis: ok', {
    fromMB: +(file.size / 1e6).toFixed(1), toMB: +(out.size / 1e6).toFixed(1),
    fromEdge: Math.max(outW, outH), toEdge: Math.max(encW, encH),
  });
  return out;
}

/**
 * Phase 1 — find and track every face.
 * @param {File|Blob} file
 * @param {{onProgress?: (p:number)=>void, signal?: AbortSignal, thorough?: boolean, everyNthFrame?: number}} opts
 */
export async function analyzeVideo(file, { onProgress, signal, thorough = false, everyNthFrame = null } = {}) {
  if (!isWebCodecsSupported()) throw new Error('This browser cannot process video. Try Chrome, Edge or Safari 17+.');

  const { video, readSamples } = await openMP4(file);
  const rotation = rotationFromMatrix(video.matrix);
  const rotator = rotation ? new FrameRotator(rotation) : null;

  // YuNet is far more accurate but costs a few hundred milliseconds a frame rather than ten, so
  // every second frame is sampled by default. The tracker already predicts through gaps — that is
  // exactly what its prediction and reacquisition states are for — so the cost lands on analysis
  // time rather than on the quality of the tracked path.
  const detector = await new YuNetDetector().load();

  // Spread the detection budget across the clip. A short video still gets every frame or close to
  // it; a long one gets a wider stride rather than a longer wait.
  const totalFrames = video.nbSamples || Math.round((video.durationSeconds || 10) * (video.fps || 30));
  const fps = video.fps || 30;
  const budgetStride = Math.ceil(totalFrames / DETECTION_BUDGET);
  const timeStride = Math.max(1, Math.floor(fps * MAX_SAMPLE_SECONDS));
  const stride = everyNthFrame ?? Math.max(1, Math.min(budgetStride, timeStride));
  /**
   * The video-time gap a sample must clear before the next one is taken, in seconds — the same
   * density `stride` targets, just expressed as time instead of a frame count.
   *
   * `stride` alone chooses samples by decoded-frame *index*, which quietly assumes detection never
   * falls behind decode. On a device where a single inference takes longer than one stride interval,
   * the frame that lands on the next index multiple arrives while the detector is still `busy` on
   * the previous one and is dropped outright — and the index keeps counting up regardless, so the
   * *next* index multiple can just as easily arrive mid-inference too. Nothing here forces the next
   * attempt back onto alignment with real elapsed video time, so a slow device can lose several
   * stride cycles in a row rather than one. Gating on elapsed time instead means the very next frame
   * decoded once the detector frees up is eligible immediately — the achieved rate degrades to
   * "as fast as this device's detector can go," rather than to whatever the index happened to land on.
   */
  const targetInterval = stride / fps;
  let lastSampledTime = -Infinity;
  const tracker = new FaceTracker();
  /** @type {{t:number, dets:{box:any, score:number}[]}[]} */
  const weakByTime = [];

  const scratch = document.createElement('canvas');
  const sctx = scratch.getContext('2d', { willReadFrequently: false });

  let processed = 0;
  let failure = null;
  let inferMsTotal = 0;
  const analyzeStart = performance.now();
  /**
   * One inference at a time.
   *
   * ONNX Runtime rejects overlapping `run()` calls on a session outright ("Session already
   * started"), and a decoder happily emits frames an order of magnitude faster than detection
   * consumes them. Nothing here can be fire-and-forget: the feeder below waits on this flag, which
   * is what makes a single reused scratch canvas safe as well.
   */
  let busy = false;
  /**
   * Presentation time of the first decoded frame, subtracted from every keyframe this pass records.
   *
   * A clip trimmed on a phone carries an edit list, so its first frame's raw container timestamp is
   * not necessarily zero — `exportVideo` already normalises for exactly this reason. This pass has to
   * match that normalisation, because the times it records end up compared directly against
   * `<video>.currentTime` during playback, which the browser *does* always start at zero. Left
   * un-normalised, every keyframe here would sit at a constant offset from where the editor looks
   * for it — the same few tens of milliseconds on every single frame, for the life of the track.
   */
  let baseTimestamp = null;

  const decoder = new VideoDecoder({
    error: (e) => { failure = e; },
    output: (frame) => {
      try {
        if (baseTimestamp === null) baseTimestamp = frame.timestamp;
        if (signal?.aborted || failure || busy) return;
        const tSeconds = (frame.timestamp - baseTimestamp) / 1e6;
        if (tSeconds - lastSampledTime < targetInterval) return;
        lastSampledTime = tSeconds;

        // Drawn synchronously, then the frame is released immediately — holding VideoFrames across
        // an await is how a long clip exhausts memory.
        // Rotation and downscale in a single draw, straight to detection size.
        //
        // Rotating first into a full-size intermediate canvas meant a 4K portrait clip built a
        // 2160x3840 canvas for every sampled frame purely to throw almost all of it away a line
        // later. Phone video is routinely both 4K and rotated, so that was the common case, not
        // the exotic one.
        drawForDetection(frame, rotation, scratch, sctx, DETECT_MAX_EDGE);

        busy = true;
        const inferStart = performance.now();
        pending = detector
          // Video detection used to run at a quarter of the strength of the still path — 640px
          // against 1280, and a 0.45 score gate against 0.25 — for no better reason than speed. A
          // face the photo editor finds without trouble was being missed here, and a missed face in
          // video is not a softer failure than in a photo: it is a clear face in an exported file.
          // Scanning is now fast enough (seconds, not minutes) to afford the stronger pass.
          .detect(scratch, { thorough: false, minScore: WEAK_SCORE, checkLandmarks: true, longEdge: thorough ? 1280 : 960 })
          .then((dets) => {
            inferMsTotal += performance.now() - inferStart;
            const ranked = [...dets].sort((a, b) => b.score - a.score);
            tracker.update(ranked.filter((d) => d.score >= STRONG_SCORE), tSeconds);
            weakByTime.push({ t: tSeconds, dets: ranked.slice(0, WEAK_PER_FRAME) });
            processed++;
          })
          .catch((err) => { failure = failure || err; })
          .finally(() => { busy = false; });
      } catch (err) {
        failure = failure || err;
      } finally {
        frame.close();
      }
    },
  });
  decoder.configure(decoderConfig(video));

  /** @type {Promise<void>} */
  let pending = Promise.resolve();

  // Samples are collected first, then fed in a loop that can actually wait. `readSamples` delivers
  // every sample synchronously, which leaves no point at which to apply backpressure.
  const samples = [];
  await readSamples((s) => samples.push(s), null);

  for (let i = 0; i < samples.length; i++) {
    if (signal?.aborted || failure) break;
    const s = samples[i];
    decoder.decode(new EncodedVideoChunk({
      type: s.is_sync ? 'key' : 'delta',
      timestamp: (s.cts / s.timescale) * 1e6,
      duration: (s.duration / s.timescale) * 1e6,
      data: s.data,
    }));
    // Let the decoder and the detector drain before queueing more, so neither the frame queue nor
    // the detection backlog can grow with the length of the video.
    while (!failure && (decoder.decodeQueueSize > 2 || busy)) await yieldToBrowser();
    if (onProgress) onProgress(Math.min(0.99, (i + 1) / samples.length));
  }

  await decoder.flush();
  await pending;
  decoder.close();

  // Diagnostic only — nothing here affects the result. Left in deliberately: when tracking lags a
  // fast-moving subject, the question is always "is detection too slow to keep up on this device,"
  // and there was previously no way to answer that except by guessing. This pass runs to
  // completion regardless of how long each inference takes — nothing here is paced to real-time
  // playback — so `avgSampleGapMs` close to `targetIntervalMs` should hold on any device; a slow
  // `avgInferMs` only makes this whole function take longer to return, not the eventual keyframes
  // any sparser.
  console.info('[BYB] video analysis', {
    provider: detector.provider,
    totalMs: Math.round(performance.now() - analyzeStart),
    framesAnalyzed: processed,
    avgInferMs: processed ? Math.round(inferMsTotal / processed) : null,
    targetIntervalMs: Math.round(targetInterval * 1000),
    avgSampleGapMs: processed > 1 ? Math.round(((weakByTime[weakByTime.length - 1]?.t ?? 0) - (weakByTime[0]?.t ?? 0)) * 1000 / (processed - 1)) : null,
  });
  detector.close();
  if (failure) throw failure;
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

  return {
    stride,
    // Handed back so a correction in the editor can re-track from the user's position without
    // decoding the file again. This is the whole reason weak detections were retained.
    detections: weakByTime,
    // Merged again *after* backfilling. Extending tracks changes the very thing merging judges
    // them on: two tracks that were legitimately separate — different stretches of the clip, no
    // overlap — can both be pulled back to the start and end up sitting on the same face for the
    // same seconds. Merging only before the extension left those as duplicates.
    regions: extendToClipEnd(tracker.remerge(
      backfillRegions(
        tracker.finish({ maxRegions: 24 }),
        weakByTime.sort((a, b) => a.t - b.t),
      ),
    ), video.durationSeconds, (stride / (video.fps || 30)) * 1.5).map((r) => ({
      ...r,
      style: 'blur',
      intensity: 0.6,
      feather: 0.35,
      shape: 'ellipse',
      sizeScale: 1,
      manualSegments: [],
      enabled: true,
    })),
    meta: { ...video, rotation, framesAnalyzed: processed, stride, totalFrames },
  };
}

/**
 * Finds an encoder configuration the browser will actually accept.
 *
 * The level in an AVC codec string is a hard ceiling on resolution, not a hint: `avc1.640028` is
 * High profile Level 4.0, which tops out around 1080p. Handing it a 4K frame makes the encoder
 * error and close itself, and the only symptom the user saw was a later `flush()` complaining that
 * the codec was closed — a message describing the consequence rather than the cause.
 *
 * Levels are tried highest-first, and if none accepts the source resolution the output is halved
 * and the search repeats. A 4K export downscaled to 1080p is a far better outcome than an export
 * that fails.
 *
 * @returns {Promise<{config: VideoEncoderConfig, width: number, height: number}|null>}
 */
async function findEncoderConfig(width, height, fps, quality = 'standard') {
  const LEVELS = ['avc1.640034', 'avc1.640033', 'avc1.64002A', 'avc1.640028', 'avc1.42E028'];

  let w = width, h = height;
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const codec of LEVELS) {
      const config = {
        codec, width: w, height: h,
        bitrate: pickBitrate(w, h, fps, quality),
        framerate: fps,
        latencyMode: 'quality',
        avc: { format: 'avc' },
      };
      try {
        const probe = await VideoEncoder.isConfigSupported(config);
        if (probe?.supported) {
          // The browser's normalised config is used, but `avc.format` is forced back on.
          //
          // `isConfigSupported` may return a config without that member, and the default is Annex-B.
          // An Annex-B encoder emits chunks with no decoder description, so the muxer ends up with
          // a null `decoderConfig` and fails at the very end with "Cannot read properties of null
          // (reading 'colorSpace')" — an error that says nothing about the cause and arrives only
          // after the whole clip has been encoded.
          return { config: { ...(probe.config || config), avc: { format: 'avc' } }, width: w, height: h };
        }
      } catch { /* try the next candidate */ }
    }
    w = Math.max(2, Math.round(w / 2) & ~1);
    h = Math.max(2, Math.round(h / 2) & ~1);
  }
  return null;
}

/**
 * Bits per pixel per frame for each quality step.
 *
 * `analysis` is deliberately far richer than anything a user downloads — this copy is never seen,
 * so file size buys nothing, while detection accuracy is the entire point of making it. A reference
 * export from an iPhone's own 720p mode ran at ~7.2Mbps; `standard`'s 0.09bpp only reaches ~2.5Mbps
 * at that resolution, compressed hard enough to plausibly cost detection real information on its
 * own, on top of anything resolution or frame rate explain.
 */
const QUALITY_BPP = { analysis: 0.28, high: 0.14, standard: 0.09, low: 0.05 };

/**
 * Carries a track that runs to the last sampled frame through to the true end of the clip.
 *
 * Detection is sampled, so the final keyframe lands slightly before the video actually finishes.
 * That short tail then falls outside the track's span and the blur is dropped — the editor showed
 * the last frame uncovered while the export, which never evaluates past its final decoded frame,
 * still covered it. Preview and export disagreeing about what is covered is the one thing this app
 * must never do, and here the editor was the more alarming of the two: it showed a bare face on a
 * frame that was, in fact, blurred.
 *
 * Only tracks that were still live at the last sample are extended. A subject who left earlier is
 * left alone.
 */
function extendToClipEnd(regions, duration, tolerance) {
  if (!duration || !Number.isFinite(duration)) return regions;
  for (const r of regions) {
    const kfs = r.keyframes;
    if (!kfs?.length) continue;
    const last = kfs[kfs.length - 1];
    if (duration - last.time > 0 && duration - last.time <= tolerance) {
      kfs.push({ ...last, time: duration, center: { ...last.center }, size: { ...last.size } });
    }
  }
  return regions;
}

function pickBitrate(w, h, fps, quality = 'standard') {
  const bpp = QUALITY_BPP[quality] ?? QUALITY_BPP.standard;
  const ceiling = quality === 'high' ? 40_000_000 : 24_000_000;
  return Math.round(Math.min(ceiling, Math.max(1_000_000, w * h * fps * bpp)));
}

/**
 * Phase 2 — render the blur in and encode.
 * @param {File|Blob} file
 * @param {any[]} regions
 * @param {{onProgress?: (p:number)=>void, signal?: AbortSignal, keepAudio?: boolean}} opts
 * @returns {Promise<Blob>}
 */
export async function exportVideo(file, regions, { onProgress, signal, keepAudio = true, maxHeight = 0, quality = 'standard' } = {}) {
  const { video, audio, readSamples } = await openMP4(file);
  const rotation = rotationFromMatrix(video.matrix);
  const rotator = rotation ? new FrameRotator(rotation) : null;
  const swap = rotation === 90 || rotation === 270;
  const outW = (swap ? video.height : video.width) & ~1;
  const outH = (swap ? video.width : video.height) & ~1;
  const fps = Math.max(1, Math.round(video.fps || 30));

  // A requested ceiling is applied before the encoder is probed, so asking for 1080p costs 1080p
  // of encoding rather than encoding 4K and shrinking it afterwards. Fewer pixels through the
  // encoder is the only thing that meaningfully shortens a long export.
  let wantW = outW, wantH = outH;
  if (maxHeight > 0 && Math.max(outW, outH) > maxHeight) {
    const scale = maxHeight / Math.max(outW, outH);
    wantW = Math.max(2, Math.round(outW * scale) & ~1);
    wantH = Math.max(2, Math.round(outH * scale) & ~1);
  }

  const picked = await findEncoderConfig(wantW, wantH, fps, quality);
  if (!picked) throw new Error('This browser cannot encode video at any size it was offered.');
  const encW = picked.width, encH = picked.height;
  const downscaled = encW !== outW || encH !== outH;

  const renderer = new BlurRenderer();
  /** Only needed when the encoder could not take the source resolution. */
  let scaleCanvas = null, scaleCtx = null;
  if (downscaled) {
    scaleCanvas = document.createElement('canvas');
    scaleCanvas.width = encW; scaleCanvas.height = encH;
    scaleCtx = scaleCanvas.getContext('2d');
  }

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    fastStart: 'in-memory',
    video: { codec: 'avc', width: encW, height: encH, frameRate: fps },
    ...(keepAudio && audio
      ? { audio: { codec: 'aac', sampleRate: audio.sampleRate, numberOfChannels: audio.channels } }
      : {}),
  });

  let failure = null;

  let sawDecoderConfig = false;
  const encoder = new VideoEncoder({
    error: (e) => { failure = e; },
    output: (chunk, meta) => {
      // Wrapped, because an exception thrown here disappears: WebCodecs swallows it, the flush
      // still resolves, and the only evidence is the muxer complaining hundreds of frames later
      // that it was never given a decoder config.
      try {
        muxer.addVideoChunk(chunk, meta);
        if (meta?.decoderConfig) sawDecoderConfig = true;
      } catch (err) {
        failure = failure || err;
      }
    },
  });
  encoder.configure(picked.config);

  let encoded = 0;
  const total = video.nbSamples || 0;

  /**
   * Presentation time of the first frame, subtracted from everything written out.
   *
   * A clip trimmed on a phone does not start at zero — it carries an edit list, so the first frame
   * arrives with a non-zero or negative composition time. The muxer requires timestamps that start
   * at zero and only increase; given anything else it throws on the very first chunk, which is how
   * a perfectly good export died with a complaint about a null colour space.
   */
  let baseTimestamp = null;

  const decoder = new VideoDecoder({
    error: (e) => { failure = e; },
    output: (frame) => {
      try {
        if (signal?.aborted || failure) return;
        if (baseTimestamp === null) baseTimestamp = frame.timestamp;
        const t = frame.timestamp / 1e6;

        const active = [];
        for (const r of regions) {
          if (r.enabled === false) continue;
          const resolved = resolveAt(r, t);
          if (!resolved || resolved.hidden) continue;
          active.push({ box: resolved.box, style: r.style, intensity: resolved.intensity, feather: r.feather, shape: r.shape });
        }

        let canvas = renderer.render(frame, active, rotation);
        if (downscaled) {
          scaleCtx.drawImage(canvas, 0, 0, encW, encH);
          canvas = scaleCanvas;
        }

        const outFrame = new VideoFrame(canvas, {
          timestamp: Math.max(0, frame.timestamp - baseTimestamp),
          duration: frame.duration ?? Math.round(1e6 / fps),
        });
        // Force a keyframe every two seconds so the exported file seeks properly in players and
        // social uploaders, which a single-keyframe encode does not.
        encoder.encode(outFrame, { keyFrame: encoded % (fps * 2) === 0 });
        outFrame.close();
        encoded++;
        if (onProgress && total) onProgress(Math.min(1, encoded / total));
      } catch (err) {
        // An exception thrown inside a WebCodecs output callback is not observable by the caller —
        // it does not reject the flush and it does not reach the `error` handler. Recording it
        // here is the only way a render fault surfaces as itself rather than as a confusing
        // "muxer had no chunks" failure thousands of frames later.
        failure = failure || err;
      } finally {
        frame.close();
      }
    },
  });
  decoder.configure(decoderConfig(video));

  const audioSink = keepAudio && audio
    ? (s) => {
        // Audio is copied through as-is rather than decoded and re-encoded. Nothing in this app
        // touches sound, so re-encoding it would only cost quality and time.
        // Shifted by the same origin as the video, or the two tracks drift apart.
        muxer.addAudioChunkRaw(
          s.data,
          s.is_sync ? 'key' : 'delta',
          Math.max(0, (s.cts / s.timescale) * 1e6 - (baseTimestamp ?? 0)),
          (s.duration / s.timescale) * 1e6,
          audio.description ? { decoderConfig: { codec: audio.codec, sampleRate: audio.sampleRate, numberOfChannels: audio.channels, description: audio.description } } : undefined,
        );
      }
    : null;

  // Samples are collected, then fed in a loop that waits — the same shape as the analysis pass.
  //
  // Without this the decoder ran flat out while the encoder trailed behind, and every frame waiting
  // in between is an uncompressed 4K surface of roughly twelve megabytes. A hundred frames of lead
  // is over a gigabyte, which is why exporting a long clip locked the whole browser up rather than
  // simply being slow.
  const videoSamples = [];
  await readSamples((s) => videoSamples.push(s), audioSink);

  for (let i = 0; i < videoSamples.length; i++) {
    if (signal?.aborted || failure) break;
    const s = videoSamples[i];
    decoder.decode(new EncodedVideoChunk({
      type: s.is_sync ? 'key' : 'delta',
      timestamp: (s.cts / s.timescale) * 1e6,
      duration: (s.duration / s.timescale) * 1e6,
      data: s.data,
    }));
    // Released as we go so the parser can drop what it has already handed over.
    videoSamples[i] = null;
    while (!failure && !signal?.aborted
           && (decoder.decodeQueueSize > 2 || encoder.encodeQueueSize > 4)) {
      await yieldToBrowser();
    }
  }

  const safeFlush = async (codec) => {
    if (codec.state !== 'configured') return;
    try { await codec.flush(); } catch (err) { failure = failure || err; }
  };
  await safeFlush(decoder);
  if (decoder.state !== 'closed') decoder.close();
  await safeFlush(encoder);
  if (encoder.state !== 'closed') encoder.close();
  renderer.dispose();

  // Reported before the flush errors, because a codec that closed itself on an earlier fault will
  // also refuse to flush — and that second complaint says nothing about what actually went wrong.
  if (failure) throw failure;
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
  if (encoded === 0) throw new Error('No frames could be rendered from this video.');
  // Checked before finalising, because the muxer's own complaint about this arrives as an error
  // about a null colour space and gives no hint that the encoder never described itself.
  if (!sawDecoderConfig) {
    throw new Error('The encoder did not describe its output, so the file could not be written. '
      + 'Try a different resolution or quality setting.');
  }

  try {
    muxer.finalize();
  } catch (err) {
    throw new Error(`The video could not be finalised: ${err?.message || err}`);
  }
  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  blob.downscaled = downscaled ? { from: [outW, outH], to: [encW, encH] } : null;
  return blob;
}
