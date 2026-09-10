/**
 * Face detection.
 *
 * Wraps MediaPipe's BlazeFace behind a narrow interface (`detect` in, normalized boxes out) so the
 * model underneath can be swapped for a heavier ONNX detector later without touching the tracker,
 * the editor or either export path. That seam matters: BlazeFace is fast and small, which is what
 * makes a no-upload product viable at all, but it is weaker than a server-side model on profile
 * faces and small faces in crowds. `thorough` mode below is the answer to most of that gap.
 *
 * Everything is loaded same-origin from ./vendor and ./models. Nothing here touches the network at
 * runtime, which is what lets the app ship a `connect-src 'none'` CSP and mean it.
 */

import { FilesetResolver, FaceDetector } from '../../vendor/tasks-vision/vision_bundle.mjs';
import { nms, cluster } from './nms.js';
import { iou } from '../core/geometry.js';
import { PersonFilter } from './personFilter.js';

/** Grid divisions tried in order, coarsest first. */
const TILE_LEVELS = [2, 4, 8, 12];
/**
 * Fraction each tile is grown by.
 *
 * 0.5 rather than a token overlap, because corroboration is only a usable signal if every part of
 * the picture actually falls inside more than one tile. At 0.25 a face sitting near a tile's centre
 * was seen exactly once, could never collect a second vote, and was thrown away by the consensus
 * filter — which cost precisely the small faces the tiling exists to find.
 */
const TILE_OVERLAP = 0.25;
/** Below this the tile holds less than a face and subdividing further only costs time. */
const MIN_TILE_SOURCE_PX = 150;
/** Every tile is drawn at this size before detection, upscaling the small ones. */
const TILE_RENDER_PX = 512;
/**
 * A detection is kept if it either scored well on its own or was seen by more than one tile.
 * Tiling raises recall a long way but also invents boxes; requiring corroboration for the
 * unconfident ones removes most of those without giving the recall back.
 */
const CONFIDENT_ALONE = 0.4;

/** An n x n grid of overlapping tiles in normalized coordinates. */
function gridTiles(n, overlap) {
  const step = 1 / n;
  const size = Math.min(1, step * (1 + overlap));
  const tiles = [];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const x = Math.max(0, Math.min(1 - size, i * step - (size - step) / 2));
      const y = Math.max(0, Math.min(1 - size, j * step - (size - step) / 2));
      tiles.push({ x, y, w: size, h: size });
    }
  }
  return tiles;
}

const APP_ROOT = new URL('../../', import.meta.url);
const WASM_PATH = new URL('vendor/tasks-vision/wasm', APP_ROOT).href;
const MODEL_PATH = new URL('models/blaze_face_short_range.tflite', APP_ROOT).href;

/** @typedef {{box: import('../core/geometry.js').Rect, score: number}} Detection */

let filesetPromise = null;
function fileset() {
  if (!filesetPromise) filesetPromise = FilesetResolver.forVisionTasks(WASM_PATH);
  return filesetPromise;
}

export class Detector {
  /** @param {'IMAGE'|'VIDEO'} runningMode */
  constructor(runningMode = 'IMAGE') {
    this.runningMode = runningMode;
    this.detector = null;
    this._tileCanvas = null;
    this._personFilter = null;
  }

  async load({ minConfidence = 0.4 } = {}) {
    if (this.detector) return this;
    const fs = await fileset();
    this.detector = await FaceDetector.createFromOptions(fs, {
      baseOptions: {
        modelAssetPath: MODEL_PATH,
        // GPU is materially faster and is what makes per-frame video detection realistic. MediaPipe
        // falls back to CPU on its own where WebGL isn't available, so this is a preference rather
        // than a requirement.
        delegate: 'GPU',
      },
      runningMode: this.runningMode,
      // Kept deliberately low. The gate that matters is `minScore` at call time; setting it high
      // here would silently cap recall no matter how finely the image is tiled, and for this
      // product a missed face costs far more than a spurious box the user deletes in one click.
      minDetectionConfidence: minConfidence,
      minSuppressionThreshold: 0.3,
    });
    return this;
  }

  /**
   * @param {HTMLImageElement|HTMLCanvasElement|ImageBitmap|OffscreenCanvas|VideoFrame} source
   * @param {{thorough?: boolean, timestampMs?: number, minScore?: number, onProgress?: (p:number)=>void}} opts
   * @returns {Promise<Detection[]>} normalized boxes, largest-first
   */
  async detect(source, { thorough = false, timestampMs, minScore = 0.25, onProgress, rejectNonPeople = false } = {}) {
    if (!this.detector) await this.load();
    const w = source.width || source.videoWidth || source.displayWidth;
    const h = source.height || source.videoHeight || source.displayHeight;

    /** Every look at the image, tagged by which tile produced it. Clustered once, at the end. */
    const raw = this._run(source, timestampMs, w, h)
      .filter((d) => d.score >= minScore)
      .map((d) => ({ ...d, source: 'full' }));

    if (!thorough) {
      return raw.sort((a, b) => b.box.w * b.box.h - a.box.w * a.box.h);
    }

    // Coarse-to-fine search.
    //
    // The model resizes whatever it is given to 128x128, so a face's *fraction of the input* is the
    // only thing deciding whether it can be seen at all. On a 2400px photo a 60px face is 2.5% of
    // the frame — about three pixels after that resize, which no threshold recovers. Detecting
    // each tile separately puts the same face back into the size range the model handles, because
    // it is a far larger fraction of a tile than of the whole picture.
    //
    // Levels stop early once one contributes nothing new, so a portrait pays for a pass or two
    // while a crowd shot is searched all the way down.
    for (const n of TILE_LEVELS) {
      if (Math.max(w, h) / n < MIN_TILE_SOURCE_PX) break;

      const before = raw.length;
      const seen = raw.map((d) => d.box);
      const tiles = gridTiles(n, TILE_OVERLAP);
      let added = 0;

      for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        const sub = this._crop(source, t, w, h);
        if (!sub) continue;
        for (const d of this._run(sub, timestampMs, sub.width, sub.height)) {
          if (d.score < minScore) continue;
          const box = {
            x: t.x + d.box.x * t.w, y: t.y + d.box.y * t.h,
            w: d.box.w * t.w, h: d.box.h * t.h,
          };
          if (!seen.some((e) => iou(e, box) > 0.3)) added++;
          raw.push({ box, score: d.score, source: `${n}:${i}` });
        }
        onProgress?.((i + 1) / tiles.length);
      }

      if (raw.length === before || added === 0) break;
    }

    // Clustered once over every look, so a face corroborated by three tiles carries three votes
    // rather than being collapsed level by level.
    let merged = cluster(raw, 0.3)
      .filter((d) => d.votes > 1 || d.score >= CONFIDENT_ALONE);

    if (rejectNonPeople) {
      try {
        this._personFilter = this._personFilter || new PersonFilter();
        merged = await this._personFilter.apply(source, merged);
      } catch (err) {
        // Losing the filter costs precision, not correctness — every real face still gets through.
        console.warn('person filter unavailable:', err?.message);
      }
    }

    return merged.sort((a, b) => b.box.w * b.box.h - a.box.w * a.box.h);
  }

  _run(source, timestampMs, w, h) {
    const result = this.runningMode === 'VIDEO'
      ? this.detector.detectForVideo(source, timestampMs ?? performance.now())
      : this.detector.detect(source);

    return (result.detections || []).map((d) => {
      const b = d.boundingBox;
      return {
        box: { x: b.originX / w, y: b.originY / h, w: b.width / w, h: b.height / h },
        score: d.categories?.[0]?.score ?? 1,
      };
    });
  }

  _crop(source, tile, w, h) {
    const sw = Math.round(tile.w * w), sh = Math.round(tile.h * h);
    if (sw < 24 || sh < 24) return null;
    if (!this._tileCanvas) this._tileCanvas = document.createElement('canvas');
    const c = this._tileCanvas;
    const scale = TILE_RENDER_PX / Math.max(sw, sh);
    c.width = Math.max(2, Math.round(sw * scale));
    c.height = Math.max(2, Math.round(sh * scale));
    const ctx = c.getContext('2d', { willReadFrequently: false });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, Math.round(tile.x * w), Math.round(tile.y * h), sw, sh, 0, 0, c.width, c.height);
    return c;
  }

  close() {
    this.detector?.close?.();
    this.detector = null;
    this._personFilter?.close?.();
    this._personFilter = null;
  }
}
