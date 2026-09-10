/**
 * Normalized geometry helpers.
 *
 * Every box in this app is normalized (0..1) with a top-left origin, relative to the *upright*
 * image — i.e. after EXIF orientation has been applied. Keeping one convention everywhere is what
 * lets detection, tracking, the editor and both export paths share the same numbers without any of
 * them knowing the source's pixel dimensions.
 *
 * @typedef {{x:number, y:number, w:number, h:number}} Rect
 */

/** @returns {Rect} */
export function rect(x, y, w, h) { return { x, y, w, h }; }

/** @param {Rect} r */
export function centerOf(r) { return { x: r.x + r.w / 2, y: r.y + r.h / 2 }; }

/** @returns {Rect} */
export function fromCenterSize(cx, cy, w, h) { return { x: cx - w / 2, y: cy - h / 2, w, h }; }

/**
 * Grows a box about its centre. Used for coverage padding: a raw face box from the detector stops
 * at the jaw and hairline, which leaves ears, chin and forehead exposed.
 * @param {Rect} r @param {number} scale
 */
export function padRect(r, scale) {
  return fromCenterSize(r.x + r.w / 2, r.y + r.h / 2, r.w * scale, r.h * scale);
}

/** Clamps to the unit square without changing the centre more than it has to. @param {Rect} r */
export function clampRect(r) {
  const x = Math.max(0, Math.min(1, r.x));
  const y = Math.max(0, Math.min(1, r.y));
  return { x, y, w: Math.max(0, Math.min(1 - x, r.w)), h: Math.max(0, Math.min(1 - y, r.h)) };
}

/** @param {Rect} a @param {Rect} b */
export function iou(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  const iw = x2 - x1, ih = y2 - y1;
  if (iw <= 0 || ih <= 0) return 0;
  const inter = iw * ih;
  return inter / (a.w * a.h + b.w * b.h - inter);
}

/** Centre-to-centre distance, normalized. Used for looser reacquisition than IoU allows. */
export function centerDistance(a, b) {
  const ca = centerOf(a), cb = centerOf(b);
  return Math.hypot(ca.x - cb.x, ca.y - cb.y);
}

/** @param {Rect} a @param {Rect} b @param {number} t */
export function lerpRect(a, b, t) {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, w: a.w + (b.w - a.w) * t, h: a.h + (b.h - a.h) * t };
}

/** @param {Rect} r @param {number} px @param {number} py */
export function containsPoint(r, px, py) {
  return px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;
}

export function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

/**
 * Coverage padding for a detected face box, as a multiplier.
 *
 * A fixed 2.0 was carried over from the iOS app, where Vision returns a tight box around the
 * features. YuNet's boxes already include more of the head, and doubling one is only reasonable
 * while the face is small: on a close-up filling half the frame it produced a blur covering
 * nearly the whole picture.
 *
 * So the padding tapers with size. A distant face still gets a generous margin, because a detector
 * box on a 20-pixel face really does stop at the features and the cost of under-covering is high.
 * A close-up gets much less, because the box is already most of the head.
 */
export function coveragePadding(box) {
  const size = Math.max(box.w, box.h);
  return clamp(2.0 - size * 1.5, 1.3, 2.0);
}
