/**
 * Rejects face detections that don't sit on a person.
 *
 * Tiling the image finds far more real faces, but it also asks the model the same question a few
 * hundred times, and a detector run that often will eventually say yes to something that isn't a
 * face. On the photo that prompted this — a dark venue, stage lights, bokeh — the false positives
 * were overwhelmingly small bright round blobs, which is exactly what a face looks like once it is
 * a dozen pixels across.
 *
 * Semantic segmentation settles it cheaply. A stage light has no hair, no skin and no clothes
 * anywhere near it; a person in a crowd does. One inference over the whole frame is enough to test
 * every candidate, so this costs a fixed ~30ms rather than scaling with the number of tiles.
 *
 * Deliberately lenient. Its job is to remove the obvious non-people, not to adjudicate marginal
 * faces — a real face wrongly discarded here is the one failure this product cannot have.
 *
 * DISABLED BY DEFAULT, and it should stay that way until it is re-measured on real crowd photos.
 * On the recall benchmark it removed useful false positives *and every genuine face*, taking recall
 * from 16/24 to 0/24. That benchmark composites faces onto a flat background with no bodies, which
 * is unfair to a segmenter — but the model here is `selfie_multiclass`, trained on close-up single
 * subjects, and a dimly-lit crowd of distant strangers is just as far outside its training as the
 * benchmark is. Since the two explanations cannot be told apart without real crowd photos, and
 * being wrong means silently leaving a child's face uncovered, it stays off.
 */

import { FilesetResolver, ImageSegmenter } from '../../vendor/tasks-vision/vision_bundle.mjs';

const APP_ROOT = new URL('../../', import.meta.url);
const WASM_PATH = new URL('vendor/tasks-vision/wasm', APP_ROOT).href;
const MODEL_PATH = new URL('models/selfie_multiclass_256x256.tflite', APP_ROOT).href;

/** selfie_multiclass categories: 0 background, 1 hair, 2 body-skin, 3 face-skin, 4 clothes, 5 other. */
const PERSON = new Set([1, 2, 3, 4, 5]);
const HEADISH = new Set([1, 2, 3]);

/** Any person material at all within the box. */
const MIN_PERSON = 0.12;
/** Hair or skin specifically — a weaker requirement, since a face is mostly one of those. */
const MIN_HEADISH = 0.05;
/** A detection this confident is kept regardless; segmentation is the weaker signal of the two. */
const TRUST_SCORE = 0.7;

let filesetPromise = null;
function fileset() {
  if (!filesetPromise) filesetPromise = FilesetResolver.forVisionTasks(WASM_PATH);
  return filesetPromise;
}

export class PersonFilter {
  constructor() { this.segmenter = null; }

  async load() {
    if (this.segmenter) return this;
    const fs = await fileset();
    this.segmenter = await ImageSegmenter.createFromOptions(fs, {
      baseOptions: { modelAssetPath: MODEL_PATH, delegate: 'GPU' },
      runningMode: 'IMAGE',
      outputCategoryMask: true,
      outputConfidenceMasks: false,
    });
    return this;
  }

  /**
   * @param {TexImageSource} source
   * @param {{box:import('../core/geometry.js').Rect, score:number}[]} detections
   * @returns {Promise<typeof detections>}
   */
  async apply(source, detections) {
    if (!detections.length) return detections;
    if (!this.segmenter) await this.load();

    const result = this.segmenter.segment(source);
    const mask = result.categoryMask;
    if (!mask) { result.close?.(); return detections; }

    const mw = mask.width, mh = mask.height;
    const data = mask.getAsUint8Array();

    const kept = detections.filter((d) => {
      if (d.score >= TRUST_SCORE) return true;

      const x0 = Math.max(0, Math.floor(d.box.x * mw));
      const y0 = Math.max(0, Math.floor(d.box.y * mh));
      const x1 = Math.min(mw, Math.ceil((d.box.x + d.box.w) * mw));
      const y1 = Math.min(mh, Math.ceil((d.box.y + d.box.h) * mh));
      // A box smaller than a mask pixel cannot be judged, so it is let through rather than
      // discarded on no evidence.
      if (x1 - x0 < 1 || y1 - y0 < 1) return true;

      let person = 0, headish = 0, n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const c = data[y * mw + x];
          if (PERSON.has(c)) person++;
          if (HEADISH.has(c)) headish++;
          n++;
        }
      }
      if (n === 0) return true;
      return person / n >= MIN_PERSON || headish / n >= MIN_HEADISH;
    });

    result.close?.();
    return kept;
  }

  close() { this.segmenter?.close?.(); this.segmenter = null; }
}
