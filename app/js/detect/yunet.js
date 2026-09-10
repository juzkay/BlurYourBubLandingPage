/**
 * YuNet face detection.
 *
 * Replaces BlazeFace, which is built for a face at arm's length and fails on exactly the pictures
 * this product exists for: a class photo, a school concert, a crowded room. YuNet is trained on
 * WIDER FACE — crowds, tiny faces, and hard negatives — so the stage lights and bokeh that the
 * previous detector kept reporting as children are the sort of thing it was explicitly taught to
 * reject.
 *
 * Chosen over the stronger-on-paper alternatives for a reason that has nothing to do with
 * accuracy: SCRFD and the InsightFace family are released for non-commercial research, and the
 * Ultralytics YOLO-face models are AGPL. Both are licensing traps for a paid product. YuNet is MIT,
 * 227KB, and runs entirely on the user's machine — nothing here contacts the network after load.
 *
 * The 2026may revision is used rather than 2023mar because it accepts a dynamic input size. That
 * matters more than it sounds: 2023mar is fixed at 640x640, so every photo would be squashed to
 * that regardless of shape, and the smallest detectable face would be pinned to whatever 640px
 * implies. Feeding a large input directly is what lets tiling be dialled back.
 */

import * as ort from '../../vendor/ort/ort.webgpu.min.mjs';
import { nms } from './nms.js';

const APP_ROOT = new URL('../../', import.meta.url);
ort.env.wasm.wasmPaths = new URL('vendor/ort/', APP_ROOT).href;
// Threads need cross-origin isolation, which static hosting cannot set via <meta>. Asking for them
// anyway makes the session fail to build rather than quietly running single-threaded.
ort.env.wasm.numThreads = 1;
ort.env.wasm.simd = true;
ort.env.logLevel = 'error';

const MODEL_PATH = new URL('models/yunet_2026may.onnx', APP_ROOT).href;

/**
 * WebGPU first, CPU second.
 *
 * The wasm backend is single-threaded here — real threads need cross-origin isolation, which
 * static hosting cannot switch on from a meta tag — so a video's worth of frames on CPU is
 * genuinely slow. WebGPU sidesteps that entirely and is available in every browser this app
 * already requires for WebCodecs. ORT falls through to wasm on its own where it isn't, so this is
 * a preference rather than a requirement.
 */
const PROVIDERS = ['webgpu', 'wasm'];

/** YuNet emits three feature levels; these are their strides in input pixels. */
const STRIDES = [8, 16, 32];
/** Input dimensions must be whole multiples of the largest stride. */
const ALIGN = 32;

/** @typedef {{box: import('../core/geometry.js').Rect, score: number, landmarks?: number[][]}} Detection */

let sessionPromise = null;

export class YuNet {
  constructor() {
    this.session = null;
    this._canvas = null;
    this._ctx = null;
  }

  async load() {
    if (this.session) return this;
    if (!sessionPromise) {
      sessionPromise = ort.InferenceSession.create(MODEL_PATH, {
        executionProviders: PROVIDERS,
        graphOptimizationLevel: 'all',
      }).then((session) => ({ session, provider: 'webgpu' })).catch((err) => {
        // A WebGPU failure must not take detection down with it.
        console.warn('WebGPU session failed, retrying on CPU:', err?.message);
        sessionPromise = null;
        return ort.InferenceSession.create(MODEL_PATH, {
          executionProviders: ['wasm'], graphOptimizationLevel: 'all',
        }).then((session) => ({ session, provider: 'wasm' }));
      });
    }
    const { session, provider } = await sessionPromise;
    this.session = session;
    // Single-threaded wasm (see the module doc above) runs a video's worth of frames far slower
    // than webgpu — knowing which one actually loaded is the difference between "detection is
    // slow because this device fell back to CPU" and an actual bug, and there was previously no
    // way to tell them apart from outside this file.
    this.provider = provider;
    return this;
  }

  /**
   * Runs the network once over `source`, scaled so its long edge is `longEdge`.
   *
   * @param {TexImageSource} source
   * @param {{longEdge?: number, minScore?: number}} opts
   * @returns {Promise<Detection[]>} boxes normalized to `source`
   */
  async infer(source, { longEdge = 640, minScore = 0.5 } = {}) {
    if (!this.session) await this.load();

    const sw = source.width || source.videoWidth || source.displayWidth;
    const sh = source.height || source.videoHeight || source.displayHeight;
    const scale = Math.min(1.6, longEdge / Math.max(sw, sh));

    // Letterboxed into an aligned canvas rather than stretched: distorting the aspect ratio makes
    // every face a slightly wrong shape, which costs both recall and box accuracy.
    const dw = Math.round(sw * scale), dh = Math.round(sh * scale);
    const W = Math.max(ALIGN, Math.ceil(dw / ALIGN) * ALIGN);
    const H = Math.max(ALIGN, Math.ceil(dh / ALIGN) * ALIGN);

    if (!this._canvas) {
      this._canvas = document.createElement('canvas');
      this._ctx = this._canvas.getContext('2d', { willReadFrequently: true });
    }
    const c = this._canvas, ctx = this._ctx;
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, dw, dh);

    const { data } = ctx.getImageData(0, 0, W, H);
    const plane = W * H;
    const input = new Float32Array(3 * plane);
    // NCHW, BGR, raw 0-255 — YuNet applies no mean/std normalisation of its own.
    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      input[p] = data[i + 2];
      input[plane + p] = data[i + 1];
      input[2 * plane + p] = data[i];
    }

    const feeds = { input: new ort.Tensor('float32', input, [1, 3, H, W]) };
    const out = await this.session.run(feeds);

    const found = [];
    for (const stride of STRIDES) {
      const cls = out[`cls_${stride}`].data;
      const obj = out[`obj_${stride}`].data;
      const bbox = out[`bbox_${stride}`].data;
      const kps = out[`kps_${stride}`]?.data;
      const gw = Math.floor(W / stride), gh = Math.floor(H / stride);

      for (let r = 0; r < gh; r++) {
        for (let col = 0; col < gw; col++) {
          const i = r * gw + col;
          // Geometric mean of the classification and objectness heads, matching OpenCV's reference
          // postprocessing. Using either alone is noticeably noisier.
          const score = Math.sqrt(clamp01(cls[i]) * clamp01(obj[i]));
          if (score < minScore) continue;

          const cx = (col + bbox[i * 4 + 0]) * stride;
          const cy = (r + bbox[i * 4 + 1]) * stride;
          const bw = Math.exp(bbox[i * 4 + 2]) * stride;
          const bh = Math.exp(bbox[i * 4 + 3]) * stride;

          // Back out of the letterbox to the source's own normalized coordinates.
          const x = (cx - bw / 2) / dw;
          const y = (cy - bh / 2) / dh;
          const w = bw / dw, h = bh / dh;
          if (w <= 0 || h <= 0 || x > 1 || y > 1 || x + w < 0 || y + h < 0) continue;

          const det = { box: { x, y, w, h }, score };
          if (kps) {
            det.landmarks = [];
            for (let k = 0; k < 5; k++) {
              det.landmarks.push([
                ((col + kps[i * 10 + k * 2]) * stride) / dw,
                ((r + kps[i * 10 + k * 2 + 1]) * stride) / dh,
              ]);
            }
          }
          found.push(det);
        }
      }
    }
    return found;
  }
}

function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

/**
 * Geometry sanity check on the five landmarks (eyes, nose, mouth corners).
 *
 * A real face puts its eyes above its mouth and roughly level with each other. A light or a
 * patterned surface that scores well rarely does both. This is the precision signal BlazeFace could
 * not offer at all, and unlike the segmentation filter it needs no second model and no assumption
 * about what surrounds the face.
 */
export function landmarksPlausible(det) {
  if (!det.landmarks || det.landmarks.length < 5) return true;
  const [rEye, lEye, nose, rMouth, lMouth] = det.landmarks;
  const eyeY = (rEye[1] + lEye[1]) / 2;
  const mouthY = (rMouth[1] + lMouth[1]) / 2;
  if (!(eyeY < mouthY)) return false;
  if (!(nose[1] > eyeY - det.box.h * 0.15)) return false;

  const eyeSpan = Math.abs(lEye[0] - rEye[0]);
  if (eyeSpan < det.box.w * 0.12) return false;
  // Eyes wildly out of level relative to how far apart they are means the "face" is not one.
  if (Math.abs(lEye[1] - rEye[1]) > eyeSpan * 1.6) return false;
  return true;
}

/**
 * Drop-in replacement for `Detector`, exposing the same `detect(source, opts)` contract so the
 * tracker, editor, bulk flow and both export paths are unaffected by which engine is in use.
 *
 * Tiling is kept but shallow. YuNet accepts a large input directly and is genuinely good at small
 * faces, so most of the brute force BlazeFace needed should be unnecessary — the tiles are here as
 * a second opinion on very large images, not as the main mechanism.
 */
export class YuNetDetector {
  constructor() {
    this.net = new YuNet();
    this._tileCanvas = null;
  }

  async load() { await this.net.load(); this.provider = this.net.provider; return this; }

  /**
   * @param {TexImageSource} source
   * @param {{thorough?:boolean, minScore?:number, onProgress?:(p:number)=>void, checkLandmarks?:boolean}} opts
   */
  async detect(source, { thorough = false, minScore = 0.45, onProgress, checkLandmarks = true, longEdge } = {}) {
    const w = source.width || source.videoWidth || source.displayWidth;
    const h = source.height || source.videoHeight || source.displayHeight;

    let found = await this.net.infer(source, { longEdge: longEdge ?? (thorough ? 1280 : 640), minScore });

    if (thorough && Math.max(w, h) >= 1400) {
      const n = 2;
      const step = 1 / n, size = Math.min(1, step * 1.3);
      let done = 0;
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          const t = {
            x: Math.max(0, Math.min(1 - size, i * step - (size - step) / 2)),
            y: Math.max(0, Math.min(1 - size, j * step - (size - step) / 2)),
            w: size, h: size,
          };
          const sub = this._crop(source, t, w, h);
          if (sub) {
            for (const d of await this.net.infer(sub, { longEdge: 960, minScore })) {
              found.push({
                score: d.score,
                box: { x: t.x + d.box.x * t.w, y: t.y + d.box.y * t.h, w: d.box.w * t.w, h: d.box.h * t.h },
                landmarks: d.landmarks?.map(([lx, ly]) => [t.x + lx * t.w, t.y + ly * t.h]),
              });
            }
          }
          onProgress?.(++done / (n * n));
        }
      }
    }

    if (checkLandmarks) found = found.filter(landmarksPlausible);
    return nms(found, 0.3).sort((a, b) => b.box.w * b.box.h - a.box.w * a.box.h);
  }

  _crop(source, tile, w, h) {
    const sw = Math.round(tile.w * w), sh = Math.round(tile.h * h);
    if (sw < 32 || sh < 32) return null;
    if (!this._tileCanvas) this._tileCanvas = document.createElement('canvas');
    const c = this._tileCanvas;
    c.width = sw; c.height = sh;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, Math.round(tile.x * w), Math.round(tile.y * h), sw, sh, 0, 0, sw, sh);
    return c;
  }

  close() {}
}
