/**
 * One Euro filter — the same jitter reduction the iOS `RectSmoother` applies before recording
 * tracked boxes.
 *
 * The point of One Euro over a plain low-pass is that its cutoff adapts to speed: a stationary
 * face gets heavy smoothing (kills detector jitter, which is what makes a blur look like it's
 * vibrating), while a fast-moving one gets almost none (so the blur doesn't lag behind the face
 * and expose it). A fixed smoothing factor cannot do both, and getting that wrong is visible.
 */
class OneEuro {
  constructor({ minCutoff = 1.0, beta = 0.02, dCutoff = 1.0 } = {}) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.x = null;
    this.dx = 0;
    this.t = null;
  }

  static alpha(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }

  /** @param {number} value @param {number} timestamp seconds */
  filter(value, timestamp) {
    if (this.x === null || this.t === null) {
      this.x = value; this.t = timestamp; return value;
    }
    const dt = Math.max(1e-3, timestamp - this.t);
    this.t = timestamp;

    const dxRaw = (value - this.x) / dt;
    const aD = OneEuro.alpha(this.dCutoff, dt);
    this.dx = aD * dxRaw + (1 - aD) * this.dx;

    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    const a = OneEuro.alpha(cutoff, dt);
    this.x = a * value + (1 - a) * this.x;
    return this.x;
  }

  reset() { this.x = null; this.dx = 0; this.t = null; }
}

/**
 * Four independent One Euro filters over a rect.
 *
 * Filters centre and size rather than the raw x/y/w/h corners deliberately: smoothing corners
 * independently lets width breathe out of phase with position, which reads as the box wobbling.
 */
export class RectSmoother {
  constructor(opts) {
    this.cx = new OneEuro(opts); this.cy = new OneEuro(opts);
    this.w = new OneEuro(opts); this.h = new OneEuro(opts);
  }

  /** @param {import('./geometry.js').Rect} r @param {number} t */
  smooth(r, t) {
    const cx = this.cx.filter(r.x + r.w / 2, t);
    const cy = this.cy.filter(r.y + r.h / 2, t);
    const w = this.w.filter(r.w, t);
    const h = this.h.filter(r.h, t);
    return { x: cx - w / 2, y: cy - h / 2, w, h };
  }

  reset() { this.cx.reset(); this.cy.reset(); this.w.reset(); this.h.reset(); }
}
