/** Same synthetic crowd as recall.html, run against YuNet at several input sizes. */
import { YuNet, landmarksPlausible } from '../js/detect/yunet.js';
import { Detector } from '../js/detect/detector.js';
import { decodeImage } from '../js/image/decode.js';
import { iou } from '../core-shim.js';
import { nms } from '../js/detect/nms.js';

const out = document.getElementById('out');
const log = (s) => { out.textContent += '\n' + s; };

const SOURCE = '../../blur-videos-photos.png';
const CROP = { x: 0.235, y: 0.225, w: 0.225, h: 0.135 };
const ROWS = [0.20, 0.12, 0.08, 0.05, 0.035, 0.025];
const PER_ROW = 4;
const W = 2400, H = 1600;

async function build() {
  const { bitmap } = await decodeImage(await (await fetch(SOURCE)).blob(), {});
  const face = await createImageBitmap(bitmap,
    Math.round(CROP.x * bitmap.width), Math.round(CROP.y * bitmap.height),
    Math.round(CROP.w * bitmap.width), Math.round(CROP.h * bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#123'; ctx.fillRect(0, 0, W, H);
  const truth = [];
  const rowH = H / ROWS.length;
  ROWS.forEach((frac, r) => {
    const fw = frac * W, fh = fw * (face.height / face.width);
    for (let i = 0; i < PER_ROW; i++) {
      const x = (i + 0.5) * (W / PER_ROW) - fw / 2;
      const y = r * rowH + (rowH - fh) / 2;
      ctx.drawImage(face, x, y, fw, fh);
      truth.push({ frac, box: { x: x / W, y: y / H, w: fw / W, h: fh / H } });
    }
  });
  return { canvas, truth };
}

function score(truth, found) {
  const hit = new Set();
  for (const t of truth) for (const d of found) if (iou(t.box, d.box) > 0.15) { hit.add(t); break; }
  const byRow = {};
  for (const t of truth) {
    byRow[t.frac] = byRow[t.frac] || { total: 0, found: 0 };
    byRow[t.frac].total++; if (hit.has(t)) byRow[t.frac].found++;
  }
  return { found: hit.size, total: truth.length, byRow, extra: Math.max(0, found.length - hit.size) };
}

function line(label, s, ms) {
  const per = ROWS.map((f) => `${Math.round(f*W)}px:${s.byRow[f].found}/${s.byRow[f].total}`).join('  ');
  log(`${label.padEnd(30)} ${String(s.found).padStart(2)}/${s.total}  extra ${String(s.extra).padStart(2)}  ${String(ms).padStart(5)}ms   ${per}`);
}

(async () => {
  out.textContent = 'building…';
  const { canvas, truth } = await build();
  out.textContent = `ground truth ${truth.length} faces\n`;

  const y = await new YuNet().load();
  for (const longEdge of [640, 960, 1280, 1600, 2000]) {
    for (const minScore of [0.4, 0.6]) {
      const t0 = performance.now();
      let d = await y.infer(canvas, { longEdge, minScore });
      d = nms(d, 0.3);
      const ms = Math.round(performance.now() - t0);
      line(`yunet @${longEdge} s${minScore}`, score(truth, d), ms);
    }
  }

  log('');
  const t0 = performance.now();
  let d = await y.infer(canvas, { longEdge: 1600, minScore: 0.4 });
  d = nms(d.filter(landmarksPlausible), 0.3);
  line('yunet @1600 s0.4 +landmarks', score(truth, d), Math.round(performance.now() - t0));

  log('');
  const bf = await new Detector('IMAGE').load({ minConfidence: 0.2 });
  const t1 = performance.now();
  const bfd = await bf.detect(canvas, { thorough: true });
  line('blazeface tiled (current)', score(truth, bfd), Math.round(performance.now() - t1));

  log('\ndone');
})().catch((e) => log('ERROR ' + e.message + '\n' + e.stack));
