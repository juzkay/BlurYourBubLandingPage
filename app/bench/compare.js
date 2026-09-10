/** Runs both engines over the real sample photos and draws what each one found. */
import { Detector } from '../js/detect/detector.js';
import { YuNetDetector } from '../js/detect/yunet.js';
import { decodeImage } from '../js/image/decode.js';

const out = document.getElementById('out');
const rows = document.getElementById('rows');
const SAMPLES = ['DSC01805.jpg', 'WD240928P2 Raquel&Melvin T1311-979.jpg', 'IMG_2672.jpg', 'photo-output.png'];

function draw(bitmap, dets, colour, maxW = 1100) {
  const scale = Math.min(1, maxW / bitmap.width);
  const c = document.createElement('canvas');
  c.width = Math.round(bitmap.width * scale);
  c.height = Math.round(bitmap.height * scale);
  const ctx = c.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, c.width, c.height);
  ctx.lineWidth = Math.max(2, c.width / 400);
  ctx.strokeStyle = colour;
  ctx.font = `${Math.max(11, c.width / 70)}px monospace`;
  ctx.fillStyle = colour;
  for (const d of dets) {
    const x = d.box.x * c.width, y = d.box.y * c.height;
    const w = d.box.w * c.width, h = d.box.h * c.height;
    ctx.strokeRect(x, y, w, h);
    ctx.fillText(d.score.toFixed(2), x, Math.max(10, y - 2));
  }
  return c;
}

(async () => {
  const bf = await new Detector('IMAGE').load({ minConfidence: 0.2 });
  const yn = await new YuNetDetector().load();
  out.textContent = 'engines loaded';

  for (const name of SAMPLES) {
    try {
      const blob = await (await fetch('samples/' + encodeURIComponent(name))).blob();
      const { bitmap } = await decodeImage(blob, { maxEdge: 2400 });

      const t0 = performance.now();
      const a = await bf.detect(bitmap, { thorough: true });
      const t1 = performance.now();
      const b = await yn.detect(bitmap, { thorough: true, minScore: 0.45 });
      const t2 = performance.now();

      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = `<h3>${name} — ${bitmap.width}x${bitmap.height}
        <span class="bf">BlazeFace ${a.length} (${Math.round(t1-t0)}ms)</span> ·
        <span class="yn">YuNet ${b.length} (${Math.round(t2-t1)}ms)</span></h3>`;
      const pair = document.createElement('div');
      pair.className = 'pair';
      for (const [label, dets, col] of [['BlazeFace tiled', a, '#ff9f6b'], ['YuNet', b, '#7ee0b8']]) {
        const fig = document.createElement('figure');
        fig.appendChild(draw(bitmap, dets, col));
        const cap = document.createElement('figcaption');
        cap.textContent = `${label} — ${dets.length} boxes`;
        fig.appendChild(cap);
        pair.appendChild(fig);
      }
      row.appendChild(pair);
      rows.appendChild(row);
      out.textContent = `done ${name}`;
      bitmap.close();
    } catch (e) {
      const d = document.createElement('div');
      d.textContent = `${name}: ERROR ${e.message}`;
      rows.appendChild(d);
    }
  }
  out.textContent = 'ALL DONE';
})().catch(e => { out.textContent = 'ERROR ' + e.message + '\n' + e.stack; });
