/**
 * Recall benchmark.
 *
 * Builds a synthetic "crowd" by compositing one known face at a range of scales, so the ground
 * truth count and each face's exact size are known. That makes the interesting question —
 * *at what size does detection stop working* — measurable, which eyeballing a real photo cannot do.
 */
import { Detector } from '../js/detect/detector.js';
import { decodeImage } from '../js/image/decode.js';
import { iou } from '../js/core/geometry.js';

const out = document.getElementById('out');
const canvas = document.getElementById('c');
const log = (s) => { out.textContent += '\n' + s; };

// The test face is whatever the detector itself finds most confidently in the source at full
// size, padded a little. Deriving it rather than hand-picking a crop is what makes the result
// meaningful: the subject is a face this detector definitely recognises, so any failure further
// down is about *scale*, not about the crop being a bad example.
const SOURCE = '../../blur-videos-photos.png';

/** Rows of faces, each row a different width as a fraction of the canvas. */
const ROWS = [0.20, 0.12, 0.08, 0.05, 0.035, 0.025];
const PER_ROW = 4;
const W = 2400, H = 1600;

/**
 * Fixed crop, not one derived from the detector.
 *
 * Deriving the test face from whatever the detector currently finds made the benchmark measure
 * itself: a change to detection changed which face got composited, and a run could collapse to
 * zero simply because it had picked a softer, smaller subject than the run before. Nothing could
 * be compared against anything. The crop is pinned here so the only variable is the detector.
 */
const CROP = { x: 0.235, y: 0.225, w: 0.225, h: 0.135 };

async function build(det) {
  const { bitmap } = await decodeImage(await (await fetch(SOURCE)).blob(), {});
  const face = await createImageBitmap(bitmap,
    Math.round(CROP.x * bitmap.width), Math.round(CROP.y * bitmap.height),
    Math.round(CROP.w * bitmap.width), Math.round(CROP.h * bitmap.height));

  // Sanity gate: if the crop is not itself detectable in isolation the numbers below mean nothing.
  const probe = document.createElement('canvas');
  probe.width = 512; probe.height = Math.round(512 * face.height / face.width);
  probe.getContext('2d').drawImage(face, 0, 0, probe.width, probe.height);
  const ok = await det.detect(probe, { thorough: false });
  log(`seed crop detectable on its own: ${ok.length ? 'yes (score ' + ok[0].score.toFixed(2) + ')' : 'NO — numbers below are meaningless'}`);

  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#123'; ctx.fillRect(0, 0, W, H);

  const truth = [];
  const rowH = H / ROWS.length;
  ROWS.forEach((frac, r) => {
    const fw = frac * W;
    const fh = fw * (face.height / face.width);
    for (let i = 0; i < PER_ROW; i++) {
      const x = (i + 0.5) * (W / PER_ROW) - fw / 2;
      const y = r * rowH + (rowH - fh) / 2;
      ctx.drawImage(face, x, y, fw, fh);
      truth.push({ frac, box: { x: x / W, y: y / H, w: fw / W, h: fh / H } });
    }
  });
  return truth;
}

function score(truth, found) {
  const hit = new Set();
  for (const t of truth) {
    for (const d of found) {
      // Generous overlap: the question is "was this face located at all", not box precision.
      if (iou(t.box, d.box) > 0.15) { hit.add(t); break; }
    }
  }
  const byRow = {};
  for (const t of truth) {
    byRow[t.frac] = byRow[t.frac] || { total: 0, found: 0 };
    byRow[t.frac].total++;
    if (hit.has(t)) byRow[t.frac].found++;
  }
  return { total: truth.length, found: hit.size, byRow, extra: Math.max(0, found.length - hit.size) };
}

(async () => {
  out.textContent = 'building…';
  const det = await new Detector('IMAGE').load({ minConfidence: 0.25 });
  const truth = await build(det);
  log(`ground truth: ${truth.length} faces (${ROWS.length} sizes x ${PER_ROW})`);

  for (const mode of [false, true]) {
    const t0 = performance.now();
    const found = await det.detect(canvas, { thorough: mode });
    const ms = Math.round(performance.now() - t0);
    const s = score(truth, found);
    log(`\n${mode ? 'THOROUGH' : 'PLAIN   '}  ${s.found}/${s.total} faces  (${ms}ms, ${s.extra} extra boxes)`);
    for (const frac of ROWS) {
      const r = s.byRow[frac];
      const px = Math.round(frac * W);
      log(`   face width ${String(px).padStart(4)}px (${(frac*100).toFixed(1)}% of frame): ${r.found}/${r.total}`);
    }
  }
  log('\ndone');
})().catch((e) => log('ERROR ' + e.message));
