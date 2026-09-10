/**
 * Multi-face tracking across video frames.
 *
 * Deliberately *not* a port of the iOS engine's structure. iOS leans on `VNTrackObjectRequest`
 * to continue a box between sparse detections because full-frame face detection there is
 * expensive — running it every frame measured ~57fps -> ~14fps and spawned duplicate tracks.
 * The web has no equivalent tracker primitive, but it also doesn't have that cost problem:
 * BlazeFace on the GPU delegate is cheap enough to run on every frame. So this detects every
 * frame and spends its effort on *association* instead, which removes tracker drift entirely —
 * the one failure mode the iOS engine works hardest to contain.
 *
 * What is carried over verbatim is everything that governs how a track *dies*, because that is
 * what users actually see: a face that briefly turns away must not lose its blur.
 */

import { iou, centerDistance, clamp, clampRect, coveragePadding } from './geometry.js';
import { RectSmoother } from './oneEuro.js';

/** @typedef {import('./geometry.js').Rect} Rect */

export const TrackState = {
  /** Matched to a detection this frame. */
  TRACKING: 'tracking',
  /** No detection matched; holding an extrapolated box with decaying confidence, still drawn. */
  PREDICTING: 'predicting',
  /** Given up on drawing, but still eligible for a looser proximity match if the face returns. */
  AWAITING: 'awaitingReacquisition',
  LOST: 'lost',
};

const DEFAULTS = {
  /** Detection score below which a box is ignored outright. */
  /**
   * Detection score below which a box is ignored outright.
   *
   * Low on purpose. Everything downstream — association, the confirmation count, the merge — is
   * there to reject rubbish; this gate exists only to keep the noise floor out. Set it high and
   * those mechanisms never get the chance to see a marginal face at all.
   */
  minConfidence: 0.3,
  /** IoU needed for a normal frame-to-frame match. */
  matchIoU: 0.25,
  /**
   * Looser, position-only match used to reacquire a track that has gone quiet. Expressed as a
   * fraction of the track's own box width so it scales with how big the face is on screen —
   * a fixed normalized distance is far too generous for a close-up and far too tight for a
   * face in the background.
   */
  reacquireDistanceFactor: 1.5,
  /**
   * Seconds a track keeps being drawn after detection stops matching it.
   *
   * Expressed in time rather than in frames because detection is sampled at a stride that varies
   * with the clip. Counting frames meant twelve missed samples was a third of a second on one
   * video and fourteen seconds on another — the same setting quietly describing two entirely
   * different behaviours.
   */
  maxPredictionSeconds: 0.5,
  /** Total seconds a quiet track stays reacquirable — covers a face leaving frame and returning. */
  reacquisitionGraceSeconds: 2.0,
  /** Frames a new detection must persist before it becomes a track, to reject one-frame flickers. */
  confirmFrames: 2,
  /**
   * `beta` is what is supposed to make this filter track a fast-moving face with almost no lag —
   * see the module doc in oneEuro.js. But boxes here are normalized to the frame (0..1), so a face
   * sprinting across the whole picture in half a second is a velocity of about 2 units/sec, not the
   * hundreds-of-pixels-per-second this filter's usual defaults assume. At that scale `beta * |dx|`
   * barely nudges the cutoff above `minCutoff`, so the filter behaved like a fixed ~1.2Hz low-pass
   * no matter how fast the subject moved — which is why a subject walking quickly toward the camera
   * showed the blur trailing visibly behind their face instead of snapping onto it. Scaled up so the
   * adaptive term actually has something to work with across the velocities this app really sees.
   */
  // `dCutoff` smooths the *velocity estimate* `beta` reads, separately from position — at 1.0 it
  // took the estimate 2-3 samples (roughly a quarter second, at this app's sample spacing) to
  // recognise a sudden burst of speed, which is a quarter second where `beta` had nothing accurate
  // to react to yet. Raised so the estimate catches up in closer to one sample.
  smoothing: { minCutoff: 1.2, beta: 6, dCutoff: 3.0 },
};

let nextTrackId = 1;

class Track {
  constructor(box, score, t, cfg) {
    this.id = `t${nextTrackId++}`;
    this.box = box;
    this.smoothed = box;
    this.score = score;
    this.state = TrackState.TRACKING;
    this.smoother = new RectSmoother(cfg.smoothing);
    this.velocity = { x: 0, y: 0 };
    this.lastSeen = t;
    this.quietSince = null;
    this.missedFrames = 0;
    this.hits = 1;
    /** @type {{time:number, box:Rect, origin:'detected'|'predicted'}[]} */
    this.samples = [];
  }

  get confirmed() { return this.hits >= this._confirmFrames; }
}

export class FaceTracker {
  constructor(config = {}) {
    this.cfg = { ...DEFAULTS, ...config, smoothing: { ...DEFAULTS.smoothing, ...(config.smoothing || {}) } };
    /** @type {Track[]} */
    this.tracks = [];
    this.lastTime = null;
  }

  /**
   * Feeds one frame of detections.
   * @param {{box:Rect, score:number}[]} detections
   * @param {number} t seconds
   * @returns {{id:string, box:Rect, state:string, score:number}[]} tracks worth drawing this frame
   */
  update(detections, t) {
    const cfg = this.cfg;
    const dt = this.lastTime === null ? 1 / 30 : Math.max(1e-3, t - this.lastTime);
    this.lastTime = t;

    const dets = detections.filter((d) => d.score >= cfg.minConfidence);

    // Extrapolate every track forward before matching. Matching against a stale box is what makes
    // fast pans drop tracks: by the time the next frame arrives the face has moved well clear of
    // where it was, and IoU against the old position is zero.
    for (const tr of this.tracks) {
      tr.predicted = {
        x: tr.box.x + tr.velocity.x * dt,
        y: tr.box.y + tr.velocity.y * dt,
        w: tr.box.w,
        h: tr.box.h,
      };
    }

    // --- Pass 1: greedy IoU association, strongest pair first. ---
    const pairs = [];
    const active = this.tracks.filter((tr) => tr.state !== TrackState.LOST && tr.state !== TrackState.AWAITING);
    for (let di = 0; di < dets.length; di++) {
      for (let ti = 0; ti < active.length; ti++) {
        const score = iou(dets[di].box, active[ti].predicted);
        if (score >= cfg.matchIoU) pairs.push({ di, ti, score });
      }
    }
    pairs.sort((a, b) => b.score - a.score);

    const usedDet = new Set(), usedTrack = new Set();
    for (const p of pairs) {
      const tr = active[p.ti];
      if (usedDet.has(p.di) || usedTrack.has(tr.id)) continue;
      usedDet.add(p.di); usedTrack.add(tr.id);
      this._accept(tr, dets[p.di], t);
    }

    // --- Pass 2: reacquire quiet tracks by proximity. ---
    // Looser than IoU on purpose: a face that left frame and came back rarely returns to an
    // overlapping box, but it does return to roughly the same part of the picture at roughly the
    // same size, which is enough to restore its identity rather than spawning a second blur.
    const quiet = this.tracks.filter((tr) => tr.state === TrackState.AWAITING);
    for (let di = 0; di < dets.length; di++) {
      if (usedDet.has(di)) continue;
      let best = null, bestDist = Infinity;
      for (const tr of quiet) {
        if (usedTrack.has(tr.id)) continue;
        const limit = Math.max(tr.box.w, tr.box.h) * cfg.reacquireDistanceFactor;
        const d = centerDistance(dets[di].box, tr.box);
        // Size has to be in the same ballpark too, otherwise a different face standing where the
        // tracked one used to be inherits its identity.
        const sizeRatio = dets[di].box.w / Math.max(1e-6, tr.box.w);
        if (d < limit && d < bestDist && sizeRatio > 0.5 && sizeRatio < 2.0) { best = tr; bestDist = d; }
      }
      if (best) {
        usedDet.add(di); usedTrack.add(best.id);
        best.smoother.reset();
        this._accept(best, dets[di], t);
      }
    }

    // --- Pass 3: unmatched detections become new tracks. ---
    for (let di = 0; di < dets.length; di++) {
      if (usedDet.has(di)) continue;
      const tr = new Track(dets[di].box, dets[di].score, t, cfg);
      tr._confirmFrames = cfg.confirmFrames;
      tr.smoothed = tr.smoother.smooth(dets[di].box, t);
      tr.samples.push({ time: t, box: tr.smoothed, origin: 'detected' });
      this.tracks.push(tr);
    }

    // --- Pass 4: age out everything that went unmatched. ---
    for (const tr of this.tracks) {
      if (tr.state === TrackState.LOST) continue;
      if (usedTrack.has(tr.id)) continue;
      this._miss(tr, t, dt);
    }

    this.tracks = this.tracks.filter((tr) => tr.state !== TrackState.LOST || tr.samples.length > 0);

    return this.tracks
      .filter((tr) => (tr.state === TrackState.TRACKING || tr.state === TrackState.PREDICTING) && tr.hits >= cfg.confirmFrames)
      .map((tr) => ({ id: tr.id, box: tr.smoothed, state: tr.state, score: tr.score }));
  }

  _accept(tr, det, t) {
    const prevCenterX = tr.box.x, prevCenterY = tr.box.y;
    const dt = Math.max(1e-3, t - tr.lastSeen);
    tr.velocity = { x: (det.box.x - prevCenterX) / dt, y: (det.box.y - prevCenterY) / dt };
    tr.box = det.box;
    tr.score = det.score;
    tr.state = TrackState.TRACKING;
    tr.missedFrames = 0;
    tr.quietSince = null;
    tr.lastSeen = t;
    tr.hits++;
    tr.smoothed = tr.smoother.smooth(det.box, t);
    if (tr.hits >= this.cfg.confirmFrames) {
      tr.samples.push({ time: t, box: tr.smoothed, origin: 'detected' });
    }
  }

  _miss(tr, t, dt) {
    const cfg = this.cfg;
    tr.missedFrames++;
    // Confidence decays rather than dropping to zero, so a face that is merely half-turned keeps
    // its blur instead of flickering off for the frames the detector can't see it.
    tr.score = tr.score * 0.85;

    if (t - tr.lastSeen <= cfg.maxPredictionSeconds) {
      tr.state = TrackState.PREDICTING;
      // Extrapolation decays and is clamped to the frame. Applying raw velocity for a dozen steps
      // sent a lost track flying off the picture — which is exactly what put blur circles hundreds
      // of pixels outside the video. Decay also means a track that has stopped being seen settles
      // rather than accelerating away on whatever its last measured speed happened to be.
      const decay = Math.pow(0.6, tr.missedFrames);
      tr.velocity = { x: tr.velocity.x * decay, y: tr.velocity.y * decay };
      tr.box = clampRect({
        x: tr.box.x + tr.velocity.x * dt,
        y: tr.box.y + tr.velocity.y * dt,
        w: tr.box.w, h: tr.box.h,
      });
      tr.smoothed = tr.smoother.smooth(tr.box, t);
      if (tr.hits >= cfg.confirmFrames) {
        tr.samples.push({ time: t, box: tr.smoothed, origin: 'predicted' });
      }
      return;
    }

    if (tr.quietSince === null) tr.quietSince = t;
    tr.state = (t - tr.quietSince) > cfg.reacquisitionGraceSeconds ? TrackState.LOST : TrackState.AWAITING;
  }

  /**
   * Merges regions that describe the same subject, after their keyframes have been extended.
   *
   * Shares its judgement with `mergeOverlappingTracks` by presenting each region in the shape that
   * function expects. Doing it a second time matters because backfilling changes the evidence:
   * tracks that never coexisted, and so could not be compared where they overlapped, may afterwards
   * cover the same seconds on the same face.
   *
   * @param {{id:string, keyframes:any[]}[]} regions
   */
  remerge(regions) {
    if (!regions || regions.length < 2) return regions;

    const asTrack = (r) => ({
      id: r.id,
      // Identity is carried explicitly. An earlier version worked out which regions had fed a
      // merged track by looking for keyframes at matching timestamps — but every region is sampled
      // on the same frames, so every region matched every track, and each merged result absorbed
      // the keyframes of all of them. Two people in shot became one track zig-zagging between their
      // faces: only ever one covered, and the blur jumping from person to person.
      _sources: [r],
      samples: r.keyframes.map((k) => ({
        time: k.time,
        box: { x: k.center.x - k.size.w / 2, y: k.center.y - k.size.h / 2, w: k.size.w, h: k.size.h },
        origin: k.origin,
      })),
    });

    const cfg = { overlapIoU: 0.2, sameSpotIoU: 0.25, restGapSeconds: 30, handoverGapSeconds: 2.5, handoverFactor: 1.6 };
    let current = regions.map(asTrack)
      .sort((a, b) => a.samples[0].time - b.samples[0].time)
      .map((tr) => ({ ...tr, _median: medianBox(tr.samples) }));

    for (let pass = 0; pass < 6; pass++) {
      const out = [];
      let mergedAny = false;
      for (const tr of current) {
        const host = out.find((o) => sameSubject(o, tr, cfg));
        if (host) {
          host.samples = [...host.samples, ...tr.samples].sort((a, b) => a.time - b.time);
          host._sources = [...host._sources, ...tr._sources];
          host._median = medianBox(host.samples);
          mergedAny = true;
        } else {
          out.push({ ...tr });
        }
      }
      current = out;
      if (!mergedAny) break;
    }

    return current.map((tr) => {
      // Rebuilt only from the regions that actually merged into this one. Where two of them
      // described the same instant, a real detection wins over an extrapolated neighbour.
      const byTime = new Map();
      for (const r of tr._sources) {
        for (const k of r.keyframes) {
          const key = k.time.toFixed(3);
          const held = byTime.get(key);
          if (!held || (held.origin !== 'detected' && k.origin === 'detected')) byTime.set(key, k);
        }
      }
      const keyframes = [...byTime.values()].sort((a, b) => a.time - b.time);
      return { ...tr._sources[0], id: tr.id, isAutoTracked: true, keyframes };
    });
  }

  /**
   * Converts finished tracks into editor regions.
   *
   * Two rules do most of the work here, both learned from a 24-second clip of one person that came
   * back with twenty-six separate blurs:
   *
   * - **A track must have been genuinely seen, repeatedly.** A face briefly mistaken on a patterned
   *   background produces one or two detections; a real face produces many. Counting only
   *   `detected` samples — never predicted ones — is what separates them.
   * - **Fragments of one face are one face.** When detection is sampled rather than run on every
   *   frame, a subject who turns away can exceed the reacquisition window and come back as a new
   *   track. Left alone, each fragment becomes its own blur, all stacked on the same head. Tracks
   *   that occupy the same part of the picture are merged back into one.
   */
  finish({ minDetections = 2, minDurationSeconds = 0.2, maxRegions = 24 } = {}) {
    const usable = this.tracks
      .map((tr) => ({ ...tr, samples: trimPredictedEnds(tr.samples) }))
      .filter((tr) => tr.samples.filter((s) => s.origin === 'detected').length >= minDetections)
      .filter((tr) => tr.samples.length > 1)
      .filter((tr) => tr.samples[tr.samples.length - 1].time - tr.samples[0].time >= minDurationSeconds);

    const merged = mergeOverlappingTracks(usable);

    return merged
      .sort((a, b) => b.samples.length - a.samples.length)
      .slice(0, maxRegions)
      .map((tr) => ({
        id: tr.id,
        isAutoTracked: true,
        keyframes: tr.samples.map((s) => ({
          time: s.time,
          center: { x: s.box.x + s.box.w / 2, y: s.box.y + s.box.h / 2 },
          size: (() => {
            const pad = coveragePadding(s.box);
            return { w: Math.min(1.2, s.box.w * pad), h: Math.min(1.2, s.box.h * pad) };
          })(),
          intensity: 0.5,
          origin: s.origin,
        })),
      }));
  }
}

/** Drops predicted samples at either end — the run where the tracker had already lost the face. */
function trimPredictedEnds(samples) {
  let a = 0, b = samples.length - 1;
  while (a <= b && samples[a].origin !== 'detected') a++;
  while (b >= a && samples[b].origin !== 'detected') b--;
  return samples.slice(a, b + 1);
}

/**
 * Merges tracks that describe the same subject.
 *
 * Two distinct things produce extra tracks, and they need different tests:
 *
 * - **Duplicates.** Two tracks alive at the same time over the same face — usually a detection
 *   that drifted enough to be associated as new. Caught by overlap while both existed.
 * - **Fragments.** One face, tracked, lost, and picked up again as a fresh track. These never
 *   coexist, so no amount of comparing them at the same instant helps. What identifies them is
 *   that one ends roughly where and when the next begins.
 *
 * Comparing medians alone caught only the first kind, which is why a moving subject still came
 * back as several separate blurs.
 */
function mergeOverlappingTracks(tracks, opts = {}) {
  const cfg = { overlapIoU: 0.2, sameSpotIoU: 0.25, restGapSeconds: 30, handoverGapSeconds: 2.5, handoverFactor: 1.6, ...opts };

  let current = [...tracks].sort((a, b) => a.samples[0].time - b.samples[0].time)
    .map((tr) => ({ ...tr, _median: medianBox(tr.samples) }));

  // Repeated to a fixed point. Merging A into B can bring B within reach of C, and a single pass
  // leaves those behind — which is how a face detected in six separate stretches stayed six
  // separate blurs even once the rules that should have joined them were right.
  for (let pass = 0; pass < 6; pass++) {
    const out = [];
    let mergedAny = false;
    for (const tr of current) {
      const host = out.find((o) => sameSubject(o, tr, cfg));
      if (host) {
        host.samples = [...host.samples, ...tr.samples].sort((a, b) => a.time - b.time);
        host._median = medianBox(host.samples);
        mergedAny = true;
      } else {
        out.push({ ...tr });
      }
    }
    current = out;
    if (!mergedAny) break;
  }
  return current;
}

/** The track's box at `t`, taken from its nearest recorded sample. */
function boxAtTime(tr, t) {
  let best = tr.samples[0], bestGap = Infinity;
  for (const s of tr.samples) {
    const gap = Math.abs(s.time - t);
    if (gap < bestGap) { bestGap = gap; best = s; }
  }
  return best.box;
}

function span(tr) {
  return { t0: tr.samples[0].time, t1: tr.samples[tr.samples.length - 1].time };
}

function sameSubject(a, b, cfg) {
  const sa = span(a), sb = span(b);
  const overlapping = sa.t0 <= sb.t1 && sb.t0 <= sa.t1;

  if (overlapping) {
    // Compared at the instants both existed, not by their medians. A track spanning the whole clip
    // and one spanning twenty seconds of it have medians that say nothing useful about each other,
    // which is how four tracks of the same seated man survived merging. Sampling the shared window
    // also keeps two genuinely different people apart, because their boxes disagree at every
    // instant rather than merely on average.
    const from = Math.max(sa.t0, sb.t0), to = Math.min(sa.t1, sb.t1);
    let total = 0, n = 0;
    for (let i = 0; i <= 8; i++) {
      const t = from + ((to - from) * i) / 8;
      total += iou(boxAtTime(a, t), boxAtTime(b, t));
      n++;
    }
    return n > 0 && total / n > cfg.overlapIoU;
  }

  // Disjoint in time. Merging here is safe in a way that merging concurrent tracks is not: two
  // tracks that never coexist can never need to be drawn at the same instant, so joining them can
  // not leave a second face uncovered. That asymmetry is why this side can afford to be generous.
  const gap = sb.t0 - sa.t1;
  if (gap < 0) return false;

  const endA = a.samples[a.samples.length - 1].box;
  const startB = b.samples[0].box;

  // Someone sitting still, detected in stretches minutes apart, is one subject. Position and size
  // agreeing closely is far better evidence of that than the gap being short.
  if (gap <= cfg.restGapSeconds && iou(endA, startB) > cfg.sameSpotIoU) return true;

  // Otherwise a genuine hand-over: the subject moved, so compare at the touching ends.
  if (gap > cfg.handoverGapSeconds) return false;
  const reach = Math.max(endA.w, endA.h, startB.w, startB.h) * cfg.handoverFactor;
  if (centerDistance(endA, startB) > reach) return false;
  const ratio = startB.w / Math.max(1e-6, endA.w);
  return ratio > 0.5 && ratio < 2.0;
}

function medianBox(samples) {
  const pick = (key) => {
    const vals = samples.map((s) => s.box[key]).sort((a, b) => a - b);
    return vals[Math.floor(vals.length / 2)];
  };
  return { x: pick('x'), y: pick('y'), w: pick('w'), h: pick('h') };
}

export { DEFAULTS as TRACKER_DEFAULTS };

/**
 * Extends tracks backwards and forwards through stretches where detection was too weak to stand on
 * its own.
 *
 * The case this exists for: a person sits at a desk for seventy-five seconds, and for the first six
 * the detector's best score on their face is 0.2 — far under any threshold that could be used
 * safely — then jumps to 0.93 and stays there. Nothing is wrong with the tracking; the face simply
 * is not detectable early on. The result was six seconds of completely clear face in the export,
 * which is the one outcome this product cannot have.
 *
 * A weak detection is untrustworthy *on its own*. A weak detection sitting exactly where a
 * confidently tracked face is about to appear is a different proposition entirely — it is
 * corroborated by the strong track, and that is the evidence used here. Nothing is invented: the
 * blur only extends over frames where the detector did see *something* face-shaped in the right
 * place, and it stops as soon as that stops being true.
 *
 * @param {{keyframes:{time:number,center:{x:number,y:number},size:{w:number,h:number},intensity:number,origin:string}[]}[]} regions
 * @param {{t:number, dets:{box:Rect, score:number}[]}[]} weakByTime time-sorted
 */
export function backfillRegions(regions, weakByTime, {
  // One miss ends the run. Allowing three let a track keep walking backwards past the moment its
  // subject actually entered the shot, covering empty frames on the strength of whatever the
  // detector half-noticed nearby.
  maxMisses = 1,
  reachFactor = 1.2,
  /**
   * Hard ceiling on how far a track may be extended past its confident start or end.
   *
   * Corroboration alone was letting a track walk back nearly three seconds before its subject
   * entered the room, riding on whatever the detector half-noticed near an empty chair. Weak
   * evidence is worth a moment's benefit of the doubt, not several seconds of it.
   */
  maxExtendSeconds = 1.2,
  /**
   * Deliberately low.
   *
   * Score cannot separate the two cases this has to tell apart: across the six seconds before a
   * face became detectable in a real clip, every frame's best score sat between 0.14 and 0.24 —
   * whether the subject was there or not. What does separate them is consistency. A face that is
   * present but hard to see puts a candidate in roughly the same place on frame after frame; an
   * empty room produces them sporadically. So the run is carried by `maxMisses = 1` above, and this
   * gate only keeps out the truly baseless.
   */
  minScore = 0.12,
} = {}) {
  if (!weakByTime || weakByTime.length === 0) return regions;
  const times = weakByTime.map((w) => w.t);

  for (const region of regions) {
    if (!region.keyframes || region.keyframes.length === 0) continue;

    const asKeyframe = (t, box, intensity) => {
      const pad = coveragePadding(box);
      return {
        time: t,
        center: { x: box.x + box.w / 2, y: box.y + box.h / 2 },
        size: { w: Math.min(1.2, box.w * pad), h: Math.min(1.2, box.h * pad) },
        intensity,
        // Marked `predicted`, not `detected`. These frames are held on weak evidence, so they are
        // exactly the ones worth a second look — which is what the confidence strip's amber means,
        // and what makes a single drag here fix the whole extended run rather than one instant.
        origin: 'predicted',
      };
    };

    /** Walks outward from one end of the track, absorbing corroborated weak detections. */
    const extend = (direction) => {
      const edgeKf = direction < 0 ? region.keyframes[0] : region.keyframes[region.keyframes.length - 1];
      let edge = {
        x: edgeKf.center.x - edgeKf.size.w / 2,
        y: edgeKf.center.y - edgeKf.size.h / 2,
        w: edgeKf.size.w, h: edgeKf.size.h,
      };
      const intensity = edgeKf.intensity;

      let i = direction < 0
        ? times.findIndex((t) => t >= edgeKf.time) - 1
        : times.findIndex((t) => t > edgeKf.time);
      if (i < 0 && direction < 0) i = times.length - 1;

      let misses = 0;
      const added = [];
      while (i >= 0 && i < weakByTime.length && misses <= maxMisses) {
        const entry = weakByTime[i];
        if (Math.abs(entry.t - edgeKf.time) > maxExtendSeconds) break;
        const reach = Math.max(edge.w, edge.h) * reachFactor;

        let best = null, bestDist = Infinity;
        for (const d of entry.dets) {
          if (d.score < minScore) continue;
          const pad = coveragePadding(d.box);
          const padded = {
            x: d.box.x + d.box.w / 2 - (d.box.w * pad) / 2,
            y: d.box.y + d.box.h / 2 - (d.box.h * pad) / 2,
            w: d.box.w * pad, h: d.box.h * pad,
          };
          const ratio = padded.w / Math.max(1e-6, edge.w);
          if (ratio < 0.6 || ratio > 1.7) continue;
          const dist = centerDistance(padded, edge);
          if (dist < reach && dist < bestDist) { best = d; bestDist = dist; }
        }

        if (best) {
          added.push(asKeyframe(entry.t, best.box, intensity));
          const pad = coveragePadding(best.box);
          edge = {
            x: best.box.x + best.box.w / 2 - (best.box.w * pad) / 2,
            y: best.box.y + best.box.h / 2 - (best.box.h * pad) / 2,
            w: best.box.w * pad, h: best.box.h * pad,
          };
          misses = 0;
        } else {
          misses++;
        }
        i += direction;
      }
      return added;
    };

    const before = extend(-1);
    const after = extend(1);
    if (before.length || after.length) {
      region.keyframes = [...before, ...region.keyframes, ...after].sort((a, b) => a.time - b.time);
    }
  }
  return regions;
}

/**
 * Re-tracks a region outward from a position the user has just corrected.
 *
 * A drag is the strongest evidence the app will ever get: the user has looked at the frame and said
 * *the face is here, at this instant*. Spending that on a constant offset wastes it. An offset fits
 * one moment of a movement, so a subject who was walking still needs correcting again a second
 * later — and worse, the offset has to end somewhere, at which point the blur eases back onto the
 * very path that was wrong, visibly sliding off the face to get there.
 *
 * So the corrected box is used as a seed and the track is rebuilt from it, frame by frame, out of
 * the detections the analysis pass already recorded. Nothing is re-decoded; the evidence was kept
 * precisely because a weak detection becomes trustworthy once something else vouches for its
 * position, and a correction vouches for it more strongly than anything else could.
 *
 * It stops on either of two conditions, and which one fires matters:
 *  - the detections run out, so there is nothing left to follow;
 *  - the rebuilt path agrees with what was already there, meaning the old track had recovered on
 *    its own and rewriting further would be churn.
 *
 * @param {{keyframes:any[]}} region
 * @param {{t:number, dets:{box:any, score:number}[]}[]} detections time-sorted
 * @param {number} t0 the instant the user corrected
 * @param {{x:number,y:number,w:number,h:number}} seedBox corrected box, already padded
 * @returns {{from:number, to:number, rewritten:number, rejoined:boolean}}
 */
export function retrackFrom(region, detections, t0, seedBox, {
  maxMisses = 2,
  reachFactor = 1.3,
  /**
   * How closely the rebuilt path must match the existing one to conclude the old track had already
   * recovered. Deliberately high: at 0.5 a slowly growing error still overlapped enough to read as
   * agreement, so re-tracking stopped one frame in and left the drift in place — the exact failure
   * it exists to fix.
   */
  agreeIoU = 0.85,
  /** Agreement has to hold for consecutive looks, so one coincidental overlap does not end the run. */
  agreeRun = 2,
} = {}) {
  if (!detections || detections.length === 0 || !region.keyframes?.length) {
    return { from: t0, to: t0, rewritten: 0, rejoined: false };
  }

  const times = detections.map((d) => d.t);
  const byTime = new Map(region.keyframes.map((k) => [k.time.toFixed(3), k]));
  let rewritten = 0, rejoined = false;
  let low = t0, high = t0;

  const paddedOf = (box) => {
    const pad = coveragePadding(box);
    return {
      x: box.x + box.w / 2 - (box.w * pad) / 2,
      y: box.y + box.h / 2 - (box.h * pad) / 2,
      w: Math.min(1.2, box.w * pad),
      h: Math.min(1.2, box.h * pad),
    };
  };

  const walk = (direction) => {
    let cur = { ...seedBox };
    let misses = 0;
    let agreed = 0;
    let i = direction < 0
      ? times.findIndex((t) => t >= t0) - 1
      : times.findIndex((t) => t > t0);
    if (i < 0 && direction < 0) i = times.length - 1;

    while (i >= 0 && i < detections.length && misses <= maxMisses) {
      const entry = detections[i];
      const reach = Math.max(cur.w, cur.h) * reachFactor;

      let best = null, bestDist = Infinity;
      for (const d of entry.dets) {
        const padded = paddedOf(d.box);
        const ratio = padded.w / Math.max(1e-6, cur.w);
        if (ratio < 0.55 || ratio > 1.8) continue;
        const dist = centerDistance(padded, cur);
        if (dist < reach && dist < bestDist) { best = padded; bestDist = dist; }
      }

      if (!best) { misses++; i += direction; continue; }
      misses = 0;

      const key = entry.t.toFixed(3);
      const existing = byTime.get(key);
      if (existing) {
        const oldBox = {
          x: existing.center.x - existing.size.w / 2,
          y: existing.center.y - existing.size.h / 2,
          w: existing.size.w, h: existing.size.h,
        };
        // The old track was already right here — it recovered without help, so leave it be.
        if (iou(oldBox, best) > agreeIoU) {
          if (++agreed >= agreeRun) { rejoined = true; break; }
        } else {
          agreed = 0;
        }
      }

      const kf = {
        time: entry.t,
        center: { x: best.x + best.w / 2, y: best.y + best.h / 2 },
        size: { w: best.w, h: best.h },
        intensity: region.keyframes[0].intensity,
        // The user's correction propagated: authoritative, and never a candidate for repair again.
        origin: 'manual',
      };
      byTime.set(key, kf);
      rewritten++;
      cur = best;
      if (entry.t < low) low = entry.t;
      if (entry.t > high) high = entry.t;
      i += direction;
    }
  };

  walk(1);
  walk(-1);

  if (rewritten > 0) {
    region.keyframes = [...byTime.values()].sort((a, b) => a.time - b.time);
  }
  return { from: low, to: high, rewritten, rejoined };
}
