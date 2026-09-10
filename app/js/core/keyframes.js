/**
 * Keyframe interpolation — port of the iOS `KeyframeManager`.
 *
 * This is the one path the preview and every export route share, so nothing downstream needs to
 * know whether a region was tracked, hand-placed, or hand-corrected. Keeping that single path is
 * what stops the preview and the exported file from disagreeing.
 *
 * @typedef {import('./geometry.js').Rect} Rect
 * @typedef {{time:number, center:{x:number,y:number}, size:{w:number,h:number}, intensity:number, origin:'manual'|'detected'|'predicted'}} Keyframe
 * @typedef {{time:number, center:{x:number,y:number}, hidden:boolean}} ManualSample
 * @typedef {{samples:ManualSample[], blendOut:number, sizeScale:number}} ManualSegment
 */

import { clamp } from './geometry.js';

/**
 * Seconds of slack either side of a track's span before it is treated as absent. Covers the gap
 * between sampled detection frames, so a blur does not blink out between the last sample and the
 * moment the subject actually leaves.
 */
const TRACK_EDGE_GRACE = 0.2;

/**
 * How far from an actual observation a blur may still be drawn, in seconds.
 *
 * Keyframes exist only where a face was seen, and interpolation happily draws straight across the
 * space between two of them. That is right for a gap of one or two sampled frames — the face was
 * there, the detector merely blinked — and wrong for a gap of several seconds, where what actually
 * happened is that the subject turned away. The visible result was a blur sitting on the back of
 * someone's head for as long as it took them to look up again.
 *
 * Sampling runs at 0.4s, so this bridges a couple of missed looks and no more. It is a deliberate
 * choice of precision over blanket coverage: a back of a head identifies nobody, and covering it
 * makes the tool look like it does not know what it is doing.
 */
const MAX_HOLD_SECONDS = 0.6;

/** Seconds to the nearest keyframe — how stale the nearest real observation is. */
export function gapToNearestKeyframe(keyframes, t) {
  let gap = Infinity;
  for (const k of keyframes) {
    const d = Math.abs(k.time - t);
    if (d < gap) gap = d;
  }
  return gap;
}

/**
 * Whether a region is switched on at `t`.
 *
 * Visibility is stored as a list of change points — "from this second onward, hidden" — rather than
 * as a list of ranges. Ranges have to be kept from overlapping, merged when they touch, and split
 * when one is carved out of another; change points cannot overlap by construction, so hiding a
 * stretch inside an already-hidden stretch is simply a no-op instead of a special case.
 *
 * @param {{visibility?: {time:number, hidden:boolean}[]}} region
 */
export function visibleAt(region, t) {
  const points = region.visibility;
  if (!points || points.length === 0) return true;
  let hidden = false;
  for (const p of points) {
    if (p.time > t) break;
    hidden = p.hidden;
  }
  return !hidden;
}

/** Sets the region's state from `t` onward, collapsing anything the change makes redundant. */
export function setVisibilityFrom(region, t, hidden) {
  const points = (region.visibility || []).filter((p) => Math.abs(p.time - t) > 1e-3);
  points.push({ time: t, hidden });
  points.sort((a, b) => a.time - b.time);

  // Drop points that restate the state already in force, so repeated clicks cannot pile up.
  const trimmed = [];
  let state = false;
  for (const p of points) {
    if (p.hidden === state) continue;
    trimmed.push(p);
    state = p.hidden;
  }
  region.visibility = trimmed;
  return region.visibility;
}

/** The stretches where a region is switched off, for drawing and for summarising. */
export function hiddenRanges(region, duration) {
  const points = region.visibility;
  if (!points || points.length === 0) return [];
  const out = [];
  let start = null;
  for (const p of points) {
    if (p.hidden && start === null) start = p.time;
    else if (!p.hidden && start !== null) { out.push([start, p.time]); start = null; }
  }
  if (start !== null) out.push([start, duration]);
  return out;
}

/** Binary search for the last keyframe at or before `t`. Keyframes must be time-sorted. */
function findSpan(keyframes, t) {
  let lo = 0, hi = keyframes.length - 1;
  if (t <= keyframes[0].time) return [keyframes[0], keyframes[0], 0];
  if (t >= keyframes[hi].time) return [keyframes[hi], keyframes[hi], 0];
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (keyframes[mid].time <= t) lo = mid; else hi = mid;
  }
  const a = keyframes[lo], b = keyframes[hi];
  const span = b.time - a.time;
  return [a, b, span > 0 ? (t - a.time) / span : 0];
}

/**
 * Weight of a manual segment at time `t`: 1 while the finger was down, easing to 0 across
 * `blendOut` afterwards. Without the ease the blur jumps the instant the finger lifts.
 */
function segmentWeight(seg, t) {
  const n = seg.samples.length;
  if (n === 0) return 0;
  const start = seg.samples[0].time;
  const end = seg.samples[n - 1].time;
  if (t < start) return 0;
  if (t <= end) return 1;
  const blend = seg.blendOut ?? 0.5;
  if (blend <= 0) return 0;
  const over = (t - end) / blend;
  if (over >= 1) return 0;
  // Smoothstep rather than linear so the hand-over has no visible corner in its velocity.
  const u = 1 - over;
  return u * u * (3 - 2 * u);
}

/** Interpolated manual centre at `t`, or null if `t` is outside the recorded samples. */
function segmentCenter(seg, t) {
  const s = seg.samples;
  if (s.length === 0) return null;
  if (t <= s[0].time) return s[0].center;
  if (t >= s[s.length - 1].time) return s[s.length - 1].center;
  for (let i = 1; i < s.length; i++) {
    if (s[i].time >= t) {
      const a = s[i - 1], b = s[i];
      const span = b.time - a.time;
      const p = span > 0 ? (t - a.time) / span : 0;
      return { x: a.center.x + (b.center.x - a.center.x) * p, y: a.center.y + (b.center.y - a.center.y) * p };
    }
  }
  return s[s.length - 1].center;
}

/** True if the user recorded the blur as hidden at this instant (dragged off frame mid-follow). */
function segmentHidden(seg, t) {
  const s = seg.samples;
  if (s.length === 0) return false;
  let last = s[0];
  for (const sample of s) {
    if (sample.time > t) break;
    last = sample;
  }
  return !!last.hidden;
}

/**
 * Resolves a region's box at a given time.
 *
 * @param {{keyframes:Keyframe[], center:{x:number,y:number}, size:{w:number,h:number}, intensity:number, sizeScale:number, manualSegments:ManualSegment[], isAutoTracked:boolean}} region
 * @param {number} t seconds
 * @returns {{box:Rect, intensity:number, hidden:boolean}|null}
 */
export function resolveAt(region, t) {
  const kfs = region.keyframes;
  let center, size, intensity;

  // A stretch the user has switched off outranks everything below it — including a perfectly
  // tracked face. They looked at it and said no.
  if (!visibleAt(region, t)) {
    return { box: null, intensity: region.intensity ?? 0.5, hidden: true };
  }

  // A tracked region exists only for as long as its face was actually tracked.
  //
  // Interpolation clamps to the first and last keyframe, which quietly means a track beginning at
  // five seconds also reports a box at zero — so every blur in a clip appeared from the first
  // frame, stacked over a subject who had not walked into shot yet. Outside its own span the
  // region is simply not there.
  if (kfs && kfs.length > 1) {
    const first = kfs[0].time, last = kfs[kfs.length - 1].time;
    if (t < first - TRACK_EDGE_GRACE || t > last + TRACK_EDGE_GRACE) {
      return { box: null, intensity: region.intensity ?? 0.5, hidden: true };
    }
    // Inside the span, but is there a recent observation? A long run with no keyframes means the
    // face was not visible, not that the tracker was quietly succeeding.
    //
    // A hand-traced path overrides this entirely. Those stretches are precisely the ones with no
    // keyframes to be near — the tracker had lost the face, which is why someone followed it by
    // hand — so applying the rule there would blank the blur exactly where the user was drawing it.
    const traced = (region.manualSegments || []).some((seg) => segmentWeight(seg, t) > 0);
    if (!traced && gapToNearestKeyframe(kfs, t) > MAX_HOLD_SECONDS) {
      return { box: null, intensity: region.intensity ?? 0.5, hidden: true };
    }
  }

  if (!kfs || kfs.length === 0) {
    // A hand-placed region with no keyframes is simply constant for the whole clip. It may carry
    // either centre/size (how tracked regions are described) or a plain box (how the editor
    // records one the user drew), so both are accepted here. Handling only the former is what made
    // exporting a video with any hand-drawn blur throw inside the decoder callback — where
    // WebCodecs swallows the exception, so it surfaced far downstream as an empty muxer.
    const b = region.box;
    center = region.center || (b && { x: b.x + b.w / 2, y: b.y + b.h / 2 });
    size = region.size || (b && { w: b.w, h: b.h });
    intensity = region.intensity;
    if (!center || !size) return null;
  } else if (kfs.length === 1) {
    center = kfs[0].center; size = kfs[0].size; intensity = kfs[0].intensity;
  } else {
    const [a, b, p] = findSpan(kfs, t);
    center = { x: a.center.x + (b.center.x - a.center.x) * p, y: a.center.y + (b.center.y - a.center.y) * p };
    size = { w: a.size.w + (b.size.w - a.size.w) * p, h: a.size.h + (b.size.h - a.size.h) * p };
    intensity = a.intensity + (b.intensity - a.intensity) * p;
  }

  // A manual segment *replaces* the tracked position for as long as it was recorded, then eases
  // back. Blending toward it rather than adding an offset is what makes it predictable: while the
  // finger was down the blur is exactly where the user put it. Later segments win over earlier
  // ones, so redoing a stretch works instead of compounding with the previous attempt.
  let hidden = false;
  let segScale = 1;
  for (const seg of region.manualSegments || []) {
    const w = segmentWeight(seg, t);
    if (w <= 0) continue;
    const mc = segmentCenter(seg, t);
    if (mc) {
      center = { x: center.x + (mc.x - center.x) * w, y: center.y + (mc.y - center.y) * w };
    }
    segScale = 1 + ((seg.sizeScale ?? 1) - 1) * w;
    if (w >= 1) hidden = segmentHidden(seg, t);
  }

  // A hand-drag on a tracked region moves the whole track rather than one instant. Writing to the
  // box directly would be discarded by interpolation on the very next frame — the blur would
  // appear not to move at all, which is precisely the bug the iOS size slider once had.
  if (region.nudge) { center = { x: center.x + region.nudge.x, y: center.y + region.nudge.y }; }

  // Strength is a whole-clip property the user edits live, so the region's own value wins over
  // whatever each keyframe recorded. Reading it from the keyframes meant the slider wrote to a
  // field interpolation immediately overwrote, and the video blur strength control did nothing at
  // all — the same trap the iOS size slider fell into, one field along.
  if (region.intensity !== undefined) intensity = region.intensity;

  const scale = (region.sizeScale ?? 1) * segScale;
  // Bounded here rather than at each producer, because this is the one function every caller goes
  // through. A tracked region whose keyframes drifted, plus a hand-drag offset on top, could
  // otherwise resolve to a blur several times the size of the picture positioned entirely outside
  // it — which is precisely how a one-person clip ended up ringed by circles off-frame.
  const w = clamp(size.w * scale, 0.01, 1.5);
  const h = clamp(size.h * scale, 0.01, 1.5);
  const cx = clamp(center.x, 0, 1);
  const cy = clamp(center.y, 0, 1);
  return {
    box: { x: cx - w / 2, y: cy - h / 2, w, h },
    intensity: clamp(intensity, 0, 1),
    hidden,
  };
}

/** Inserts or replaces a keyframe at `time`, keeping the array time-sorted. */
export function upsertKeyframe(keyframes, kf, epsilon = 1e-3) {
  const i = keyframes.findIndex((k) => Math.abs(k.time - kf.time) < epsilon);
  if (i >= 0) { keyframes[i] = kf; return keyframes; }
  keyframes.push(kf);
  keyframes.sort((a, b) => a.time - b.time);
  return keyframes;
}

/**
 * How far either side of the pointer a correction reaches when tracking was confident.
 * Deliberately short: if the tracker had the face, the user is nudging one moment, not rewriting a
 * stretch of the clip.
 */
const LOCAL_CORRECTION_SECONDS = 0.6;
/** Seconds over which a correction fades out at the edges of its span, so nothing jumps. */
const CORRECTION_EASE_SECONDS = 0.35;

/**
 * The stretch of a track a correction at `t` should apply to.
 *
 * This is the whole point of recording where each keyframe came from. A run of `predicted`
 * keyframes is the tracker admitting it had lost the face and was extrapolating — precisely the
 * frames most likely to be wrong, and wrong *together*. Dragging anywhere inside such a run should
 * therefore fix the entire run, because the alternative is what makes this tedious: the user
 * nudging the same slipped blur twenty times along the same bad stretch.
 *
 * Where tracking was confident, the opposite applies — one moment is being adjusted, so the reach
 * stays short.
 *
 * @param {{time:number, origin:string}[]} keyframes time-sorted
 * @param {number} t
 * @returns {{start:number, end:number, reason:'unsure'|'local'}}
 */
export function correctionSpan(keyframes, t) {
  if (!keyframes || keyframes.length === 0) {
    return { start: t - LOCAL_CORRECTION_SECONDS, end: t + LOCAL_CORRECTION_SECONDS, reason: 'local' };
  }

  let nearest = 0, gap = Infinity;
  for (let i = 0; i < keyframes.length; i++) {
    const d = Math.abs(keyframes[i].time - t);
    if (d < gap) { gap = d; nearest = i; }
  }

  if (keyframes[nearest].origin === 'predicted') {
    let a = nearest, b = nearest;
    while (a > 0 && keyframes[a - 1].origin === 'predicted') a--;
    while (b < keyframes.length - 1 && keyframes[b + 1].origin === 'predicted') b++;
    return { start: keyframes[a].time, end: keyframes[b].time, reason: 'unsure' };
  }

  return { start: t - LOCAL_CORRECTION_SECONDS, end: t + LOCAL_CORRECTION_SECONDS, reason: 'local' };
}

/** 1 inside the span, easing smoothly to 0 across `CORRECTION_EASE_SECONDS` beyond each edge. */
function correctionWeight(time, span) {
  if (time >= span.start && time <= span.end) return 1;
  const d = time < span.start ? span.start - time : time - span.end;
  if (d >= CORRECTION_EASE_SECONDS) return 0;
  const u = 1 - d / CORRECTION_EASE_SECONDS;
  return u * u * (3 - 2 * u);
}

/**
 * Prepares a correction: which keyframes move, and where they started.
 *
 * Captured once when the drag begins so that repeated pointer moves apply the *total* offset from
 * the original path rather than compounding on the previous frame's result.
 */
export function beginCorrection(region, t) {
  const span = correctionSpan(region.keyframes, t);
  const affected = [];
  for (const kf of region.keyframes || []) {
    const w = correctionWeight(kf.time, span);
    if (w > 0) affected.push({ kf, weight: w, base: { x: kf.center.x, y: kf.center.y }, origin: kf.origin });
  }
  return { span, affected };
}

/**
 * Puts a prepared correction back exactly as it was.
 *
 * Needed because a drag now serves two purposes: it shows where the face really is, and — only if
 * nothing better can be done with that — it offsets the path. Re-tracking wants the first without
 * the second, since comparing its result against keyframes the drag has already nudged makes a
 * still-growing error look like agreement.
 */
export function revertCorrection(correction) {
  for (const a of correction.affected) {
    a.kf.center = { x: a.base.x, y: a.base.y };
    a.kf.origin = a.origin;
  }
}

/** Applies a total offset to a prepared correction, and marks what the user has taken ownership of. */
export function applyCorrection(correction, dx, dy) {
  for (const a of correction.affected) {
    // Clamped as it is written, not merely as it is drawn.
    //
    // `resolveAt` already keeps the *displayed* box on screen, but the keyframes underneath were
    // free to run far outside it. Drag a blur off the picture and it would stop at the edge while
    // its real position kept travelling — so dragging back moved nothing until you had retraced the
    // entire invisible excursion. Clamping the stored value keeps the blur under the pointer in
    // both directions.
    a.kf.center = {
      x: clamp(a.base.x + dx * a.weight, 0, 1),
      y: clamp(a.base.y + dy * a.weight, 0, 1),
    };
    // The user's own positions are authoritative and must never be treated as needing repair again.
    if (a.weight > 0.999) a.kf.origin = 'manual';
  }
}

/**
 * Per-instant confidence across a set of regions, for drawing the timeline strip.
 *
 * Reports the worst state at each sample, because the strip exists to point at problems: one
 * region guessing matters more than three others being certain.
 *
 * @returns {('none'|'tracked'|'unsure')[]}
 */
export function confidenceTrack(regions, duration, samples = 320) {
  const out = new Array(samples).fill('none');
  for (let i = 0; i < samples; i++) {
    const t = (duration * i) / (samples - 1);
    let best = 'none';
    for (const r of regions) {
      if (r.enabled === false) continue;
      const kfs = r.keyframes;
      if (!kfs || kfs.length < 2) continue;
      if (t < kfs[0].time - TRACK_EDGE_GRACE || t > kfs[kfs.length - 1].time + TRACK_EDGE_GRACE) continue;
      let nearest = kfs[0], gap = Infinity;
      for (const k of kfs) { const d = Math.abs(k.time - t); if (d < gap) { gap = d; nearest = k; } }
      // Same hold rule the renderer uses, so the strip never promises a blur that is not drawn.
      if (gap > MAX_HOLD_SECONDS) continue;
      if (nearest.origin === 'predicted') { best = 'unsure'; break; }
      best = 'tracked';
    }
    out[i] = best;
  }
  return out;
}
