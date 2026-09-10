import { iou } from '../core/geometry.js';

/**
 * Non-maximum suppression.
 * @param {{box:import('../core/geometry.js').Rect, score:number}[]} boxes
 */
export function nms(boxes, threshold = 0.3) {
  const sorted = [...boxes].sort((a, b) => b.score - a.score);
  const kept = [];
  for (const cand of sorted) {
    if (!kept.some((k) => iou(cand.box, k.box) > threshold)) kept.push(cand);
  }
  return kept;
}

/**
 * Clusters overlapping detections and counts how many independent looks produced each one.
 *
 * Tiles overlap by design, so a real face is normally seen more than once — by neighbouring tiles,
 * and often at more than one grid level. A texture that happens to look face-like at one particular
 * crop and scale usually is not. That difference is the cheapest signal available for telling the
 * two apart, and it comes free with tiling that already had to overlap.
 *
 * Boxes are averaged across the cluster rather than taking the best one, which also steadies the
 * final rectangle: independent looks disagree slightly and the mean sits closer to the face than
 * any single vote.
 *
 * @param {{box:import('../core/geometry.js').Rect, score:number, source?:string}[]} boxes
 * @returns {{box:import('../core/geometry.js').Rect, score:number, votes:number}[]}
 */
export function cluster(boxes, threshold = 0.3) {
  const sorted = [...boxes].sort((a, b) => b.score - a.score);
  /** @type {{box:any, score:number, votes:number, sources:Set<string>, acc:any}[]} */
  const clusters = [];

  for (const cand of sorted) {
    const hit = clusters.find((c) => iou(cand.box, c.box) > threshold);
    if (hit) {
      // Two detections from the *same* tile are one look, not two — otherwise a single tile
      // producing a pair of overlapping boxes would vote itself past the consensus test.
      hit.sources.add(cand.source ?? 'x');
      hit.acc.x += cand.box.x; hit.acc.y += cand.box.y;
      hit.acc.w += cand.box.w; hit.acc.h += cand.box.h; hit.acc.n++;
      hit.score = Math.max(hit.score, cand.score);
    } else {
      clusters.push({
        box: cand.box, score: cand.score,
        sources: new Set([cand.source ?? 'x']),
        acc: { x: cand.box.x, y: cand.box.y, w: cand.box.w, h: cand.box.h, n: 1 },
      });
    }
  }

  return clusters.map((c) => ({
    box: { x: c.acc.x / c.acc.n, y: c.acc.y / c.acc.n, w: c.acc.w / c.acc.n, h: c.acc.h / c.acc.n },
    score: c.score,
    votes: c.sources.size,
  }));
}
