/**
 * The interactive layer over the rendered canvas.
 *
 * Handles are real DOM elements rather than shapes hit-tested on the canvas. That costs a little
 * layout work per region but buys correct pointer capture, focusable targets and sane touch
 * behaviour for free — and on a phone, "I can't grab the blur" is the difference between the tool
 * working and not.
 */

import { clamp } from '../core/geometry.js';
import { beginCorrection, applyCorrection, resolveAt } from '../core/keyframes.js';

const MIN_SIZE = 0.02;

export class RegionEditor {
  /**
   * @param {HTMLElement} stage @param {HTMLCanvasElement} canvas @param {HTMLElement} overlay
   * @param {{onChange:()=>void, onSelect:(id:string|null)=>void}} hooks
   */
  constructor(stage, canvas, overlay, hooks) {
    this.stage = stage; this.canvas = canvas; this.overlay = overlay; this.hooks = hooks;
    /** @type {any[]} */
    this.regions = [];
    this.selectedId = null;
    this.drawMode = false;
    /** Frozen boxes for the current instant, when the source is a video. */
    this.resolved = null;

    /** DOM node per region id, so `layout()` never has to scan the overlay to find one. */
    this._els = new Map();

    this._onPointerDown = this._onPointerDown.bind(this);
    stage.addEventListener('pointerdown', this._onPointerDown);
    this._ro = new ResizeObserver(() => this.layout());
    this._ro.observe(stage);
    window.addEventListener('resize', () => this.layout());
  }

  setRegions(regions) {
    this.regions = regions;
    if (!regions.some((r) => r.id === this.selectedId)) this.selectedId = null;
    this.layout();
  }

  /** For video: the boxes to show right now, keyed by region id. Null means use the region's own box. */
  setResolved(map, time) {
    this.resolved = map;
    if (time !== undefined) this.currentTime = time;
    this.layout();
  }

  select(id) {
    this.selectedId = id;
    this.layout();
    this.hooks.onSelect?.(id);
  }

  /** Flags one region as pointed-at, so hovering its chip says which circle it is. */
  setHighlight(id) {
    if (this.highlightId === id) return;
    this.highlightId = id;
    this.layout();
  }

  get selected() { return this.regions.find((r) => r.id === this.selectedId) || null; }

  /** Canvas rect in page coordinates — the mapping between normalized boxes and the screen. */
  canvasRect() {
    const c = this.canvas.getBoundingClientRect();
    const s = this.stage.getBoundingClientRect();
    return { left: c.left - s.left, top: c.top - s.top, width: c.width, height: c.height, pageLeft: c.left, pageTop: c.top };
  }

  boxOf(region) {
    // A tracked region is resolved live rather than read from the `resolved` snapshot the video
    // paint loop last handed over. That snapshot is only refreshed when something repaints the
    // video frame — which a resize or drag does not do, since neither one moves the playhead. The
    // result was the overlay sitting frozen for the whole gesture while `region.nudge`/`sizeScale`
    // changed underneath it, then snapping to the new value in one jump whenever the next unrelated
    // repaint happened to fire (scrubbing, pressing play). That freeze-then-jump is what a resize
    // looked like even after the box math itself stopped compounding — resolving here instead means
    // every `layout()` call, including the ones a drag makes every animation frame, sees the box the
    // drag just wrote, the same way a hand-drawn region's `region.box` always has.
    if (region.keyframes && region.keyframes.length) {
      const resolved = resolveAt(region, this.currentTime ?? 0);
      return resolved && !resolved.hidden ? resolved.box : null;
    }
    if (this.resolved && this.resolved.has(region.id)) return this.resolved.get(region.id);
    return region.box;
  }

  layout() {
    const rect = this.canvasRect();
    if (!rect.width || !rect.height) return;

    const wanted = new Set();
    for (const r of this.regions) {
      const box = this.boxOf(r);
      if (!box) continue;
      wanted.add(r.id);
      // Cached rather than re-queried from the DOM every call. A drag can call `layout()` once per
      // frame while the pointer moves, and `querySelector` re-scanning the overlay's children on
      // every one of those — for every region, not just the one being dragged — is exactly the kind
      // of per-event cost that turns into a visible stall once there are more than a couple of faces
      // on screen or the device doing the scanning is slow.
      let el = this._els.get(r.id);
      if (!el) {
        el = document.createElement('div');
        el.className = 'region';
        el.dataset.id = r.id;
        el.innerHTML = '<span class="kill" data-role="kill" title="Remove">×</span>'
          + '<span class="tag" data-role="tag"></span>'
          + '<span class="handle" data-role="resize"></span>';
        this.overlay.appendChild(el);
        this._els.set(r.id, el);
      }
      // Every blur carries its name, and when one is selected the rest recede. Which blur an
      // action is about to affect has to be obvious before the action, not discoverable after it.
      const isSelected = r.id === this.selectedId;
      el.className = 'region'
        + (r.shape === 'rect' ? ' rect' : '')
        + (isSelected ? ' selected' : '')
        + (r.id === this.highlightId ? ' highlight' : '')
        + (r.locked ? ' locked' : '')
        + (this.selectedId && !isSelected ? ' dim' : '')
        + (r.enabled === false ? ' off' : '');
      const tag = el.querySelector('[data-role="tag"]');
      if (tag) tag.textContent = r.label || '';
      // Smaller regions sit above larger ones. A region's hit area is its bounding rectangle, so a
      // big circle laid over a small one swallowed the small one's × entirely — the control was
      // visible but unclickable, which is worse than it being absent.
      el.style.zIndex = String(Math.round(1000 - Math.min(999, box.w * box.h * 1000)));
      el.style.left = `${rect.left + box.x * rect.width}px`;
      el.style.top = `${rect.top + box.y * rect.height}px`;
      el.style.width = `${box.w * rect.width}px`;
      el.style.height = `${box.h * rect.height}px`;
    }

    for (const el of [...this.overlay.children]) {
      if (!wanted.has(el.dataset.id)) { el.remove(); this._els.delete(el.dataset.id); }
    }
  }

  startDraw() { this.drawMode = true; this.stage.style.cursor = 'crosshair'; }

  _toNormalized(ev, rect) {
    return {
      x: clamp((ev.clientX - rect.pageLeft) / rect.width, 0, 1),
      y: clamp((ev.clientY - rect.pageTop) / rect.height, 0, 1),
    };
  }

  _onPointerDown(ev) {
    // While a follow is being recorded the stage belongs to that gesture, not to region editing.
    if (this.followMode) return;
    const rect = this.canvasRect();
    if (!rect.width) return;

    const regionEl = ev.target.closest?.('.region');
    const role = ev.target.dataset?.role;

    if (regionEl && role === 'kill') {
      const id = regionEl.dataset.id;
      this.hooks.onBeforeChange?.();
      // Spliced in place rather than reassigned. The caller holds this same array — a batch job's
      // region list, or the photo's — so replacing it here would leave every other holder pointing
      // at the pre-delete copy, and the removed blur would still be rendered and still be burned
      // into the export.
      const i = this.regions.findIndex((r) => r.id === id);
      if (i >= 0) this.regions.splice(i, 1);
      if (this.selectedId === id) this.selectedId = null;
      this.layout(); this.hooks.onChange?.();
      return;
    }

    if (this.drawMode && !regionEl) {
      this._beginDraw(ev, rect);
      return;
    }

    if (!regionEl) { this.select(null); return; }

    const region = this.regions.find((r) => r.id === regionEl.dataset.id);
    if (!region) return;
    this.select(region.id);

    // A pinned region can be chosen and removed, but not moved or resized.
    if (region.locked) { ev.preventDefault(); return; }

    // Editing a tracked region by hand at one instant would otherwise be silently discarded by
    // interpolation, exactly as the iOS size slider once was: every frame's box comes from the
    // keyframes, so writing to `box` changes nothing. Dragging therefore adjusts an offset the
    // resolver applies to the whole track.
    const startBox = { ...this.boxOf(region) };
    const startSizeScale = region.sizeScale ?? 1;
    const startNudge = { x: region.nudge?.x ?? 0, y: region.nudge?.y ?? 0 };
    const start = { x: ev.clientX, y: ev.clientY };
    let changed = false;
    const resizing = role === 'resize';
    // A tracked region is corrected across the stretch the tracker was unsure about, not at the
    // single instant under the pointer. Prepared once here so repeated moves apply a total offset
    // rather than compounding.
    const correction = (region.keyframes && region.keyframes.length && !resizing)
      ? beginCorrection(region, this.currentTime ?? 0)
      : null;

    // Listeners first, capture second, and the capture guarded.
    //
    // `setPointerCapture` throws for a pointer id the element does not consider active. Calling it
    // before the move listeners were attached meant that throw took the entire drag with it — the
    // blur simply would not move, with nothing logged and no other symptom. Capture is a nicety
    // here; the window-level listeners are what actually make dragging work.
    // Coalesced to one update per animation frame. A mouse can report movement far faster than the
    // page can usefully redraw — 120Hz+ isn't unusual — and each raw event previously ran the full
    // box math, `layout()`, and a forced-reflow `getBoundingClientRect` synchronously and immediately.
    // On a fast machine that's wasted work; on a slow one, or once a burst of events queues up faster
    // than the main thread drains them, it's exactly what stalls the tab. Only the latest pointer
    // position by the time a frame is actually due gets applied — every position in between was
    // never going to be visible anyway.
    let pending = null;
    let rafId = null;
    const flush = () => {
      rafId = null;
      const e = pending;
      if (!e) return;
      const dx = (e.clientX - start.x) / rect.width;
      const dy = (e.clientY - start.y) / rect.height;
      let box;
      if (resizing) {
        const w = Math.max(MIN_SIZE, startBox.w + dx);
        const h = Math.max(MIN_SIZE, startBox.h + dy);
        box = { x: startBox.x, y: startBox.y, w, h };
      } else {
        box = { x: clamp(startBox.x + dx, -startBox.w / 2, 1 - startBox.w / 2), y: clamp(startBox.y + dy, -startBox.h / 2, 1 - startBox.h / 2), w: startBox.w, h: startBox.h };
      }
      if (!changed) { changed = true; this.hooks.onBeforeChange?.(); }
      if (correction) {
        applyCorrection(correction, box.x - startBox.x, box.y - startBox.y);
      } else {
        this._applyBox(region, box, startBox, startSizeScale, startNudge);
      }
      this.layout();
      this.hooks.onChange?.();
    };
    const move = (e) => {
      pending = e;
      if (rafId === null) rafId = requestAnimationFrame(flush);
    };
    const up = (e) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
      // The pointerup's own position is applied even if a frame never got scheduled for it, so the
      // blur ends exactly under the pointer rather than at wherever the last animation frame landed.
      pending = e;
      flush();
      try { ev.target.releasePointerCapture?.(e.pointerId); } catch { /* was never captured */ }
      if (changed && correction) this.hooks.onCorrected?.(correction, region);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    try { ev.target.setPointerCapture?.(ev.pointerId); } catch { /* capture is optional */ }
    ev.preventDefault();
  }

  _applyBox(region, box, startBox, startSizeScale = region.sizeScale ?? 1, startNudge = region.nudge || { x: 0, y: 0 }) {
    if (region.keyframes && region.keyframes.length) {
      // Both nudge and scale are measured against the values captured once at drag start, not
      // accumulated onto whatever the previous move event already wrote. `box.x - startBox.x` is
      // already the *total* displacement from drag start (not a per-event increment), so `+=`
      // added that same growing total again on every event — and multiplying scale the same way
      // compounded it. A burst of queued pointermove events (e.g. while the renderer lags behind)
      // then applied that growth many times over in an instant, which is what turned a laggy
      // resize into a region blown up to a massive scale.
      region.nudge = { x: startNudge.x + (box.x - startBox.x), y: startNudge.y + (box.y - startBox.y) };
      if (box.w !== startBox.w) region.sizeScale = startSizeScale * (box.w / Math.max(1e-4, startBox.w));
    } else {
      region.box = box;
    }
  }

  _beginDraw(ev, rect) {
    this.hooks.onBeforeChange?.();
    const origin = this._toNormalized(ev, rect);
    const region = {
      id: `m${Date.now().toString(36)}`,
      box: { x: origin.x, y: origin.y, w: MIN_SIZE, h: MIN_SIZE },
      style: 'blur', intensity: 0.6, feather: 0.35, shape: 'ellipse',
      enabled: true, manual: true, sizeScale: 1, manualSegments: [],
    };
    this.regions.push(region);
    this.select(region.id);

    let pending = null;
    let rafId = null;
    const flush = () => {
      rafId = null;
      if (!pending) return;
      const p = this._toNormalized(pending, rect);
      region.box = {
        x: Math.min(origin.x, p.x), y: Math.min(origin.y, p.y),
        w: Math.max(MIN_SIZE, Math.abs(p.x - origin.x)), h: Math.max(MIN_SIZE, Math.abs(p.y - origin.y)),
      };
      this.layout(); this.hooks.onChange?.();
    };
    const move = (e) => {
      pending = e;
      if (rafId === null) rafId = requestAnimationFrame(flush);
    };
    const up = (e) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
      pending = e;
      flush();
      this.drawMode = false;
      this.stage.style.cursor = '';
      this.hooks.onChange?.();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    ev.preventDefault();
  }

  destroy() { this._ro.disconnect(); this.stage.removeEventListener('pointerdown', this._onPointerDown); }
}
