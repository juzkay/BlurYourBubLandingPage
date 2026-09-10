/**
 * Blur Studio — orchestration.
 *
 * Deliberately keeps originals as `File` handles and regions as plain numbers, never as decoded
 * bitmaps held across screens. A twenty-photo batch of decoded 12MP images is close to a gigabyte;
 * the same batch as file handles is a few megabytes. This is the same decision `BulkPhotoJob`
 * makes on iOS, and it matters more here because a browser tab gets far less rope than an app.
 */

import { decodeImage, makeThumbnail } from '../image/decode.js';
import { canvasToBlob, outputName, downloadBlob } from '../image/exporter.js';
import { Detector } from '../detect/detector.js';
import { YuNetDetector } from '../detect/yunet.js';
import { BlurRenderer } from '../render/blurRenderer.js';
import { RegionEditor } from './editor.js';
import { resolveAt, confidenceTrack, visibleAt, setVisibilityFrom, hiddenRanges,
         revertCorrection, applyCorrection } from '../core/keyframes.js';
import { retrackFrom } from '../core/tracker.js';
import { hasPremium, FREE_MAX_EXPORT_EDGE, FREE_QUALITIES } from '../core/entitlement.js';
import { makeZip } from '../core/zip.js';
import { padRect, clampRect, coveragePadding } from '../core/geometry.js';

const $ = (id) => document.getElementById(id);



const ui = {
  start: $('start'), workspace: $('workspace'), bulk: $('bulk'),
  view: $('view'), stage: $('stage'), overlay: $('overlay'),
  transport: $('transport'), scrub: $('scrub'), playBtn: $('playBtn'), timeLabel: $('timeLabel'),
  faceChips: $('faceChips'), faceCount: $('faceCount'),
  strength: $('strength'), feather: $('feather'), shapeRect: $('shapeRect'),
  strengthVal: $('strengthVal'), featherVal: $('featherVal'),
  exportBtn: $('exportBtn'), progress: $('progress'), progressBar: $('progressBar'), progressLabel: $('progressLabel'),
  fileName: $('fileName'), undoBtn: $('undoBtn'),
  bulkNav: $('bulkNav'), bulkPos: $('bulkPos'), bulkPrev: $('bulkPrev'), bulkNext: $('bulkNext'),
  previewBtn: $('previewBtn'), previewLabel: $('previewLabel'),
  confidence: $('confidence'), confidenceBar: $('confidenceBar'),
  fullFrameHint: $('fullFrameHint'),
  visibilityBlock: $('visibilityBlock'), visibilityWho: $('visibilityWho'),
  hideFromBtn: $('hideFromBtn'), hiddenRangesEl: $('hiddenRanges'), followBtn: $('followBtn'),
  exportDialog: $('exportDialog'), exportRes: $('exportRes'), exportQuality: $('exportQuality'),
  exportConfirm: $('exportConfirm'), exportCancel: $('exportCancel'),
  upgradeDialog: $('upgradeDialog'), upgradeWhy: $('upgradeWhy'), upgradeLater: $('upgradeLater'),
  exportEstimate: $('exportEstimate'), fullFrame: $('fullFrame'),
  loader: $('loader'), loaderMsg: $('loaderMsg'), loaderRing: $('loaderRing'), loaderPct: $('loaderPct'),
  bulkGrid: $('bulkGrid'), bulkTitle: $('bulkTitle'),
  bulkProgress: $('bulkProgress'), bulkProgressBar: $('bulkProgressBar'), bulkProgressLabel: $('bulkProgressLabel'),
  toast: $('toast'), startHint: $('startHint'),
  filePhotos: $('filePhotos'),
};

const state = {
  mode: null,
  renderer: null,
  offscreen: null,
  editor: null,
  detector: null,
  photo: null,
  video: null,
  /** @type {{file:File, name:string, regions:any[], thumb:ImageBitmap|null, status:string}[]} */
  jobs: [],
  abort: null,
};

// ---------------------------------------------------------------- helpers

let toastTimer;
function toast(message, isError = false) {
  ui.toast.textContent = message;
  ui.toast.className = 'toast' + (isError ? ' err' : '');
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { ui.toast.hidden = true; }, isError ? 6000 : 3000);
}

function setProgress(el, bar, label, pct, text) {
  el.hidden = pct === null;
  if (pct === null) return;
  bar.style.setProperty('--pct', `${Math.round(pct * 100)}%`);
  label.textContent = text || '';
}

/**
 * Full-screen busy state, using the app's own logo rather than a generic spinner.
 *
 * Scanning is now the slowest thing the user waits on, and it happens at the exact moment they are
 * deciding whether this works at all — a frozen screen reads as broken.
 *
 * @param {string} message @param {number|null} pct null for indeterminate
 */
const RING_CIRCUMFERENCE = 2 * Math.PI * 54;

function showLoader(message, pct = null) {
  ui.loaderMsg.textContent = message;
  if (pct === null) {
    ui.loaderRing.style.strokeDashoffset = String(RING_CIRCUMFERENCE);
    ui.loaderPct.textContent = '';
  } else {
    const v = Math.max(0, Math.min(1, pct));
    ui.loaderRing.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - v));
    ui.loaderPct.textContent = `${Math.round(v * 100)}%`;
  }
  ui.loader.hidden = false;
}
function hideLoader() { ui.loader.hidden = true; }

/**
 * Wipes whatever the last session left on screen.
 *
 * The loader's backdrop is deliberately translucent, so without this the previous photo stays
 * visible behind it while the next one decodes — the app appears to open the wrong file and then
 * swap it. The canvas needs clearing explicitly because a WebGL drawing buffer keeps its last
 * frame until something else is drawn into it.
 */
function clearStage() {
  stopFollow(false);
  ui.exportDialog.hidden = true;
  ui.upgradeDialog.hidden = true;
  clearUndo();
  ui.fullFrame.checked = false;
  ui.confidence.hidden = true;
  ui.visibilityBlock.hidden = true;
  state.editor?.setResolved(null);
  state.editor?.setRegions([]);
  ui.overlay.innerHTML = '';
  ui.faceChips.innerHTML = '';
  ui.faceCount.textContent = '';
  ui.fileName.textContent = '';
  state.renderer?.clear();
}

/** Hides the handles so the blur can be judged on its own, which is the whole point of a check. */
function setPreview(on) {
  ui.overlay.hidden = on;
  ui.previewBtn.setAttribute('aria-pressed', String(on));
  ui.previewLabel.textContent = on ? 'Show handles' : 'Preview';
}

function show(section) {
  for (const s of [ui.start, ui.workspace, ui.bulk]) s.hidden = s !== section;
}

/**
 * Detection engine. YuNet by default, having been measured against real photographs rather than
 * the cartoon assets that made the earlier comparison meaningless:
 *
 * - Wedding photo, five people: YuNet found exactly five, every score above 0.90. BlazeFace
 *   returned twenty — fifteen false positives on a clean, well-lit picture.
 * - Dark venue, large crowd: YuNet found seventeen faces and put a box on none of the stage
 *   lights, the cymbal or the floor, all of which BlazeFace reported as children.
 *
 * It is also about four times faster, because it does the job in one pass at high resolution
 * instead of needing dozens of tiles to compensate.
 *
 * `?engine=blazeface` keeps the old path available for comparison.
 */
const ENGINE = new URLSearchParams(location.search).get('engine') === 'blazeface' ? 'blazeface' : 'yunet';

async function detector() {
  if (!state.detector) {
    ui.startHint.textContent = 'Loading the face model (one time, ~12MB)…';
    state.detector = ENGINE === 'yunet'
      ? await new YuNetDetector().load()
      : await new Detector('IMAGE').load({ minConfidence: 0.2 });
    ui.startHint.textContent = '';
  }
  return state.detector;
}

function regionsFromDetections(dets) {
  return dets.map((d, i) => ({
    id: `f${i}_${Math.random().toString(36).slice(2, 7)}`,
    box: clampRect(padRect(d.box, coveragePadding(d.box))),
    style: 'blur', intensity: 0.5, feather: 0.18, shape: 'ellipse',
    enabled: true, score: d.score, sizeScale: 1, manualSegments: [],
  }));
}

/** Regions in the shape the renderer wants, for the given instant (videos) or as-is (stills). */
/**
 * The regions to draw at `time`.
 *
 * Everything goes through `resolveAt`, including regions that have no keyframes. Special-casing
 * those to read `r.box` directly skipped visibility and traced paths entirely — so hiding the
 * whole-frame blur changed nothing on screen, while the export (which never took that shortcut)
 * honoured it. Preview and export disagreeing about what is covered is the worst kind of bug this
 * app can have.
 */
function activeRegions(time = 0) {
  const out = [];
  for (const r of currentRegions()) {
    if (r.enabled === false) continue;
    const res = resolveAt(r, time);
    if (!res || res.hidden || !res.box) continue;
    out.push({ box: res.box, style: r.style, intensity: res.intensity, feather: r.feather, shape: r.shape });
  }
  return out;
}

function currentRegions() {
  if (state.mode === 'video') return state.video?.regions || [];
  return state.photo?.regions || [];
}

// ---------------------------------------------------------------- editor panel

function renderChips() {
  const regions = currentRegions();
  ui.faceChips.innerHTML = '';
  const enabled = regions.filter((r) => r.enabled !== false).length;
  ui.faceCount.textContent = regions.length === 0
    ? 'No faces found'
    : `${enabled} of ${regions.length} covered`;

  regions.forEach((r, i) => {
    r.label = r.id === FULL_FRAME_ID ? 'Whole frame' : (r.manual ? `Manual ${i + 1}` : `Face ${i + 1}`);

    const chip = document.createElement('div');
    chip.className = 'chip'
      + (r.enabled !== false ? ' on' : '')
      + (r.id === state.editor?.selectedId ? ' selected' : '');

    const name = document.createElement('button');
    name.type = 'button';
    name.textContent = r.label;
    name.title = `Select ${r.label} — double-click to turn it off without deleting it`;
    name.addEventListener('click', () => {
      state.editor.select(r.id);
      // Choosing a blur that is not on screen right now is otherwise a dead end: the panel names
      // it, but there is nothing to look at. Jump to the nearest moment it actually appears.
      const v = state.video;
      if (v && state.mode === 'video' && r.keyframes?.length) {
        const now = v.el.currentTime;
        const cur = resolveAt(r, now);
        if (!cur || cur.hidden) {
          let best = null, gap = Infinity;
          for (const k of r.keyframes) {
            const res = resolveAt(r, k.time);
            if (!res || res.hidden) continue;
            const d = Math.abs(k.time - now);
            if (d < gap) { gap = d; best = k.time; }
          }
          if (best !== null) {
            v.el.currentTime = best;
            toast(`Jumped to ${fmt(best)}, where ${r.label} appears.`);
          }
        }
      }
      renderChips();
      syncControlsFrom(r);
      refreshVisibility();
    });
    name.addEventListener('dblclick', () => {
      snapshotRegions();
      r.enabled = r.enabled === false;
      renderChips(); repaintCurrent();
    });

    const kill = document.createElement('button');
    kill.type = 'button';
    kill.className = 'chip-x';
    kill.textContent = '×';
    kill.title = `Remove ${r.label}`;
    kill.addEventListener('click', (e) => {
      e.stopPropagation();
      snapshotRegions();
      const list = currentRegions();
      const at = list.findIndex((x) => x.id === r.id);
      // Spliced, never reassigned: a batch job and the editor hold this same array.
      if (at >= 0) list.splice(at, 1);
      if (state.editor?.selectedId === r.id) state.editor.select(null);
      state.editor?.setRegions(list);
      toast(`${r.label} removed.`);
      renderChips(); repaintCurrent();
    });

    // Hovering says which circle this is — the only practical way to tell fifteen of them apart.
    chip.addEventListener('mouseenter', () => state.editor?.setHighlight(r.id));
    chip.addEventListener('mouseleave', () => state.editor?.setHighlight(null));

    chip.appendChild(name);
    chip.appendChild(kill);
    ui.faceChips.appendChild(chip);
  });
}

function syncControlsFrom(region) {
  if (!region) return;
  ui.strength.value = Math.round((region.intensity ?? 0.6) * 100);
  ui.feather.value = Math.round((region.feather ?? 0.35) * 100);
  ui.shapeRect.checked = region.shape === 'rect';
  ui.strengthVal.textContent = `${ui.strength.value}%`;
  ui.featherVal.textContent = `${ui.feather.value}%`;
  for (const b of document.querySelectorAll('#styleGroup button')) {
    b.classList.toggle('on', b.dataset.style === (region.style || 'blur'));
  }
}

/** Applies a control change to the selected region, or to all of them when nothing is selected. */
function applyToRegions(mutate) {
  const sel = state.editor?.selected;
  const targets = sel ? [sel] : currentRegions();
  targets.forEach(mutate);
  repaint();
}

// ---------------------------------------------------------------- painting

/**
 * Undo history for the region list.
 *
 * Snapshots are taken *before* a change rather than after, and the arrays are restored in place —
 * a batch job and the editor share one array, so replacing it would leave the batch pointing at
 * a stale copy and quietly undo nothing.
 */
const undoStack = [];
const UNDO_LIMIT = 40;

function snapshotRegions() {
  const regions = currentRegions();
  if (!regions) return;
  undoStack.push(JSON.stringify(regions));
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();
  refreshUndoButton();
}

/** Repaints whichever surface is live, so callers do not have to know which mode they are in. */
function repaintCurrent() {
  if (state.mode === 'video') { paintVideoFrame(); drawConfidence(); refreshVisibility(); }
  else repaint();
}

function refreshUndoButton() { ui.undoBtn.disabled = undoStack.length === 0; }

const fmt = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

/**
 * Keeps the visibility controls describing exactly one blur, by name.
 *
 * Hiding is destructive-looking and applies to a single region, so the panel refuses to offer the
 * action at all until it can say which one it would affect.
 */
function refreshVisibility() {
  const v = state.video;
  if (!v || state.mode !== 'video') { ui.visibilityBlock.hidden = true; return; }
  ui.visibilityBlock.hidden = false;

  const sel = state.editor?.selected;
  const t = v.el.currentTime;

  if (!sel) {
    ui.visibilityWho.textContent = 'Select a blur — click its circle or chip — to control when it shows.';
    ui.hideFromBtn.disabled = true;
    ui.hideFromBtn.textContent = 'Stop blurring from here';
    // Left enabled: with one blur it just works, with several it asks which.
    ui.followBtn.disabled = currentRegions().filter((r) => r.enabled !== false).length === 0;
    ui.followBtn.textContent = 'Follow the face';
    ui.hiddenRangesEl.innerHTML = '';
    return;
  }

  // Three different states get conflated if this only asks whether the user has hidden it: a blur
  // can be switched on and still not drawn here, because this is not a moment where its face was
  // tracked. Saying "showing" then, with nothing on screen, is the panel contradicting the picture.
  const manuallyOn = visibleAt(sel, t);
  const resolved = resolveAt(sel, t);
  const drawnHere = !!(resolved && !resolved.hidden);

  // Worded in terms of blurring rather than hiding. "Hide Face 1" reads as though it might conceal
  // the person, when it does the opposite — it takes the cover *off* them for a stretch.
  ui.visibilityWho.textContent = !manuallyOn
    ? `${sel.label} is not blurred from ${fmt(t)}.`
    : drawnHere
      ? `${sel.label} is blurred at ${fmt(t)}.`
      : `${sel.label} isn't tracked at ${fmt(t)} — nothing is blurred here.`;

  ui.hideFromBtn.disabled = false;
  ui.hideFromBtn.textContent = manuallyOn
    ? `Stop blurring from here`
    : `Start blurring from here`;
  ui.followBtn.disabled = false;

  ui.hiddenRangesEl.innerHTML = '';
  for (const [from, to] of hiddenRanges(sel, v.duration)) {
    const row = document.createElement('div');
    row.className = 'range-row';
    row.innerHTML = `<span>Not blurred ${fmt(from)} – ${fmt(to)}</span>`;
    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.textContent = 'Undo';
    undoBtn.title = 'Blur this stretch again';
    undoBtn.addEventListener('click', () => {
      snapshotRegions();
      sel.visibility = (sel.visibility || []).filter((p) => p.time !== from && p.time !== to);
      paintVideoFrame(); drawConfidence(); refreshVisibility();
    });
    row.appendChild(undoBtn);
    ui.hiddenRangesEl.appendChild(row);
  }
}

/** Rough guide to what the chosen settings will cost, since a long export is a commitment. */
function updateExportEstimate() {
  const v = state.video;
  if (!v || state.mode !== 'video') { ui.exportEstimate.textContent = ''; return; }
  const srcLong = Math.max(v.el.videoWidth || 0, v.el.videoHeight || 0) || 1080;
  const cap = Number(ui.exportRes.value) || srcLong;
  const longEdge = Math.min(srcLong, cap);
  const fps = 30;
  // Encoding cost scales with pixels, anchored on a measured ~20ms per 4K frame.
  const perFrameMs = 20 * ((longEdge * longEdge * 0.5625) / (2160 * 3840));
  const seconds = Math.round((v.duration * fps * Math.max(perFrameMs, 1.5)) / 1000);
  const mins = Math.floor(seconds / 60), rem = seconds % 60;
  ui.exportEstimate.textContent = `Roughly ${mins ? `${mins}m ` : ''}${rem}s at this size.`;
}

/**
 * A whole-frame cover, kept as an ordinary region so every existing path — preview, undo, export —
 * treats it like any other blur rather than needing a special case.
 */
const FULL_FRAME_ID = 'full-frame';
/** Video gets an extra line: the whole-frame cover need not be for the whole clip. */
function refreshFullFrameHint() {
  if (!ui.fullFrameHint) return;
  ui.fullFrameHint.textContent = state.mode === 'video'
    ? 'Covers everything, not just faces. Can be limited to part of the clip.'
    : 'Covers everything, not just faces.';
}

function setFullFrame(on) {
  const regions = currentRegions();
  if (!regions) return;
  const at = regions.findIndex((r) => r.id === FULL_FRAME_ID);
  if (on && at < 0) {
    regions.push({ id: FULL_FRAME_ID, box: { x: -0.02, y: -0.02, w: 1.04, h: 1.04 },
      style: 'blur', intensity: 0.6, feather: 0.02, shape: 'rect',
      // Pinned to the frame. "The whole frame" is what it means; letting it be dragged or resized
      // turns it into an ordinary rectangle that merely happens to start full-size, and there is no
      // way back to covering everything once it has been nudged.
      locked: true,
      enabled: true, manual: true, sizeScale: 1, manualSegments: [] });
  } else if (!on && at >= 0) {
    regions.splice(at, 1);
  }
  state.editor?.setRegions(regions);
  if (state.mode === 'video') paintVideoFrame(); else repaint();
  renderChips();
}

function clearUndo() { undoStack.length = 0; refreshUndoButton(); }

function undo() {
  if (!undoStack.length) return;
  const target = currentRegions();
  if (!target) return;
  const prev = JSON.parse(undoStack.pop());
  target.length = 0;
  for (const r of prev) target.push(r);
  state.editor?.setRegions(target);
  if (state.mode === 'video') { paintVideoFrame(); drawConfidence(); } else repaint();
  renderChips();
  refreshUndoButton();
}

const CONF_COLOURS = { tracked: '#7869E6', unsure: '#e8a33d', none: '#efeaff' };

/** Repaints the strip that shows where tracking was confident and where it was guessing. */
function drawConfidence() {
  const v = state.video;
  if (!v || state.mode !== 'video') { ui.confidence.hidden = true; return; }
  ui.confidence.hidden = false;

  const canvas = ui.confidenceBar;
  const w = Math.max(1, Math.round(canvas.getBoundingClientRect().width));
  if (canvas.width !== w) canvas.width = w;
  const ctx = canvas.getContext('2d');
  const track = confidenceTrack(v.regions, v.duration, Math.min(480, Math.max(80, w)));
  const step = w / track.length;
  ctx.clearRect(0, 0, w, canvas.height);
  for (let i = 0; i < track.length; i++) {
    ctx.fillStyle = CONF_COLOURS[track[i]];
    ctx.fillRect(i * step, 0, Math.ceil(step) + 1, canvas.height);
  }

  // The selected blur's hidden stretches are marked on the same strip, so "where did I switch this
  // one off" is answered in the place the user is already looking.
  const sel = state.editor?.selected;
  if (sel) {
    ctx.fillStyle = 'rgba(45, 27, 105, .55)';
    for (const [from, to] of hiddenRanges(sel, v.duration)) {
      const x0 = (from / v.duration) * w, x1 = (to / v.duration) * w;
      ctx.fillRect(x0, 0, Math.max(2, x1 - x0), canvas.height);
    }
  }
}

/** Jumping straight to a problem is the point; clicking the strip seeks there. */
ui.confidenceBar?.addEventListener('click', (e) => {
  const v = state.video;
  if (!v) return;
  const r = ui.confidenceBar.getBoundingClientRect();
  v.el.currentTime = ((e.clientX - r.left) / r.width) * v.duration;
  requestAnimationFrame(paintVideoFrame);
});

function ensureEditor() {
  if (state.editor) return state.editor;
  state.editor = new RegionEditor(ui.stage, ui.view, ui.overlay, {
    onBeforeChange: snapshotRegions,
    onCorrected: (correction, region) => {
      const v = state.video;
      const span = correction.span;
      const t = v?.el?.currentTime ?? 0;

      // Where the user actually put the blur: the one piece of ground truth in this interaction.
      const dragged = resolveAt(region, t);
      const seedBox = dragged && !dragged.hidden ? { ...dragged.box } : null;

      // Re-tracking only applies where the app had already admitted it was unsure.
      //
      // Otherwise it fights the user. On footage that tracks correctly, the nearest detection is by
      // definition where the blur already was, so following it simply undid every drag — the blur
      // snapped home and could not be moved at all. Amber means "I was guessing, teach me"; violet
      // means "I am confident, and if you move this you meant to".
      const teachable = span.reason === 'unsure';

      if (teachable && v && state.mode === 'video' && v.detections?.length && seedBox && region.keyframes?.length) {
        // The offset is undone before re-tracking. It exists only as a fallback, and leaving it in
        // place would have re-tracking compare its work against a path the drag already shifted —
        // under which a still-growing error reads as "the old track was fine here".
        revertCorrection(correction);
        const originalHere = resolveAt(region, t);

        const res = retrackFrom(region, v.detections, t, seedBox);
        if (res.rewritten > 0) {
          const secs = Math.max(0, res.to - res.from);
          toast(res.rejoined
            ? `Followed the face for ${secs.toFixed(1)}s, until tracking picked it up again.`
            : `Followed the face for ${secs.toFixed(1)}s from here.`);
          paintVideoFrame(); drawConfidence(); renderChips(); refreshVisibility();
          return;
        }

        // Nothing to follow — the face genuinely was not detectable here. Put the drag back, so the
        // user's correction is never silently discarded.
        if (originalHere && !originalHere.hidden) {
          applyCorrection(
            correction,
            (seedBox.x + seedBox.w / 2) - (originalHere.box.x + originalHere.box.w / 2),
            (seedBox.y + seedBox.h / 2) - (originalHere.box.y + originalHere.box.h / 2),
          );
        }
      }

      const secs = Math.max(0, span.end - span.start);
      toast(span.reason === 'unsure'
        ? `Fixed ${secs.toFixed(1)}s where tracking was unsure.`
        : 'Adjusted this moment.');
      paintVideoFrame(); drawConfidence();
    },
    onRegionsChanged: () => drawConfidence(),
    onSelect: () => { renderChips(); syncControlsFrom(state.editor.selected); refreshVisibility(); drawConfidence(); },
  });
  return state.editor;
}

function repaint() {
  if (state.mode === 'video') return; // driven by the playback loop
  if (!state.photo) return;
  state.renderer.render(state.photo.bitmap, activeRegions());
  state.editor?.layout();
}

// ---------------------------------------------------------------- photo flow

async function openPhoto(file) {
  clearStage();
  show(ui.workspace);
  ui.fileName.textContent = file.name;
  ui.transport.hidden = true;
  setBulkNav(null);
  setPreview(false);
  state.mode = 'photo';
  refreshFullFrameHint();

  showLoader('Opening photo…');
  const { bitmap } = await decodeImage(file, { maxEdge: 4096 });
  const det = await detector();
  showLoader('Scanning for faces…');
  const dets = await det.detect(bitmap, {
    thorough: true,
    onProgress: (p) => showLoader('Scanning for faces…', p),
  });
  hideLoader();

  state.photo = { file, bitmap, regions: regionsFromDetections(dets) };
  state.renderer = state.renderer || new BlurRenderer(ui.view);

  ensureEditor();
  state.editor.setResolved(null);
  state.editor.setRegions(state.photo.regions);

  repaint();
  renderChips();
  if (dets.length === 0) toast('No faces found — draw one by hand with “Add a blur”.');
}

/**
 * Opens photo `index` of the batch in the main editor.
 *
 * The bitmap is decoded on entry and released on exit rather than held for every photo in the
 * batch — the same reason the grid only ever keeps thumbnails.
 */
async function openBulkItem(index) {
  const job = state.jobs[index];
  if (!job || job.status !== 'ready') return;

  state.photo?.bitmap?.close?.();
  clearStage();
  showLoader('Opening photo…');
  const { bitmap } = await decodeImage(job.file, { maxEdge: 4096 });

  state.mode = 'photo';
  state.photo = { file: job.file, bitmap, regions: job.regions, bulkIndex: index };
  state.renderer = state.renderer || new BlurRenderer(ui.view);
  ensureEditor();

  show(ui.workspace);
  ui.transport.hidden = true;
  ui.fileName.textContent = job.name;
  setBulkNav(index);
  setPreview(false);

  state.editor.setResolved(null);
  state.editor.setRegions(job.regions);
  repaint();
  renderChips();
  hideLoader();
}

/** Shows the batch pager and relabels the buttons for batch context. */
function setBulkNav(index) {
  const inBatch = index !== undefined && index !== null;
  ui.bulkNav.hidden = !inBatch;
  $('backBtn').textContent = inBatch ? '← Back to batch' : '← Start over';
  ui.exportBtn.textContent = inBatch ? 'Done' : 'Export';
  if (!inBatch) return;
  ui.bulkPos.textContent = `Photo ${index + 1} of ${state.jobs.length}`;
  ui.bulkPrev.disabled = index === 0;
  ui.bulkNext.disabled = index === state.jobs.length - 1;
}

/**
 * Repaints the batch card for the photo being left.
 *
 * The region array itself needs no copying back — the editor mutates the very array the job holds
 * — but the card's thumbnail is a rendered bitmap and has to be redrawn to show the change.
 */
function commitBulkEdit() {
  const idx = state.photo?.bulkIndex;
  if (idx === undefined || idx === null) return;
  state.jobs[idx].regions = state.editor.regions;
  refreshCard(idx);
}

function leaveBulkItem() {
  commitBulkEdit();
  state.photo?.bitmap?.close?.();
  state.photo = null;
  state.editor?.setRegions([]);
  setBulkNav(null);
  state.mode = 'bulk';
  show(ui.bulk);
}

async function exportPhoto() {
  const canvas = state.renderer.render(state.photo.bitmap, activeRegions());
  const isPng = /\.png$/i.test(state.photo.file.name);
  const format = isPng ? 'png' : 'jpeg';
  const blob = await canvasToBlob(canvas, { format, quality: 0.94 });
  downloadBlob(blob, outputName(state.photo.file.name, format));
  toast('Saved. Location data was removed on the way out.');
}

// ---------------------------------------------------------------- bulk flow

async function openBulk(files) {
  ui.bulkGrid.innerHTML = '';
  clearStage();
  show(ui.bulk);
  state.mode = 'bulk';
  state.jobs = files.map((f) => ({ file: f, name: f.name, regions: [], thumb: null, status: 'pending' }));
  ui.bulkTitle.textContent = `${files.length} photos`;
  ui.bulkGrid.innerHTML = '';
  state.offscreen = state.offscreen || new BlurRenderer();

  showLoader('Getting ready…');
  const det = await detector();
  const cards = state.jobs.map((job, i) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'card';
    card.innerHTML = '<canvas></canvas><div class="meta"><span>Scanning…</span></div>';
    // Opening a photo from the batch is the same editor the single-photo flow uses, on the same
    // region objects — so a correction made here is the one the batch export renders, with no
    // second copy of the state to keep in step.
    // Routed through `guard` because an async click handler's rejection is otherwise invisible:
    // the editor would open onto a blank stage with nothing anywhere saying why.
    card.addEventListener('click', guard(async () => {
      if (state.jobs[i].status === 'ready') await openBulkItem(i);
    }));
    ui.bulkGrid.appendChild(card);
    return card;
  });

  for (let i = 0; i < state.jobs.length; i++) {
    const job = state.jobs[i];
    const card = cards[i];
    try {
      // Decoded at a working size, not full size: the grid only ever shows a thumbnail, and the
      // export re-decodes the original anyway. Holding full decodes here is what kills the tab.
      const { bitmap } = await decodeImage(job.file, { maxEdge: 1600 });
      const dets = await det.detect(bitmap, { thorough: true });
      job.regions = regionsFromDetections(dets);
      job.status = 'ready';

      const thumb = await makeThumbnail(bitmap, 400);
      bitmap.close();
      job.thumb = thumb;

      refreshCard(i);
    } catch (err) {
      job.status = 'failed';
      card.classList.add('warn');
      card.querySelector('.meta').innerHTML = '<span>Could not read</span>';
    }
    showLoader(`Scanning photo ${i + 1} of ${state.jobs.length}…`, (i + 1) / state.jobs.length);
  }
  hideLoader();

  const missed = state.jobs.filter((j) => j.status === 'ready' && j.regions.length === 0).length;
  if (missed) toast(`${missed} photo${missed === 1 ? '' : 's'} had no face detected — check the highlighted ones.`);
}

/** Repaints one batch card from its current regions. Called after a scan and after every edit. */
function refreshCard(index) {
  const job = state.jobs[index];
  const card = ui.bulkGrid.children[index];
  if (!job || !card || !job.thumb) return;

  const preview = state.offscreen.render(job.thumb, activeFor(job));
  const target = card.querySelector('canvas');
  target.width = preview.width; target.height = preview.height;
  target.getContext('2d').drawImage(preview, 0, 0);

  const covered = job.regions.filter((r) => r.enabled !== false).length;
  const total = job.regions.length;
  const meta = card.querySelector('.meta');
  // An unblurred photo inside a batch the user asked to blur is the one outcome worth catching
  // before they save, so it is called out rather than left to be noticed.
  if (total === 0) {
    meta.innerHTML = '<span>no faces found</span>';
    card.classList.add('warn');
  } else if (covered < total) {
    meta.innerHTML = `<span><b>${covered}</b> of ${total} covered</span>`;
    card.classList.add('warn');
  } else {
    meta.innerHTML = `<span><b>${covered}</b> face${covered === 1 ? '' : 's'} covered</span>`;
    card.classList.remove('warn');
  }
}

function activeFor(job) {
  return job.regions.filter((r) => r.enabled !== false)
    .map((r) => ({ box: r.box, style: r.style, intensity: r.intensity, feather: r.feather, shape: r.shape }));
}

async function exportBulk() {
  const entries = [];
  const usable = state.jobs.filter((j) => j.status === 'ready');
  for (let i = 0; i < usable.length; i++) {
    const job = usable[i];
    const { bitmap } = await decodeImage(job.file, { maxEdge: 4096 });
    const canvas = state.offscreen.render(bitmap, activeFor(job));
    const format = /\.png$/i.test(job.name) ? 'png' : 'jpeg';
    entries.push({ name: outputName(job.name, format), blob: await canvasToBlob(canvas, { format, quality: 0.94 }) });
    bitmap.close();
    setProgress(ui.bulkProgress, ui.bulkProgressBar, ui.bulkProgressLabel, (i + 1) / usable.length, `Rendered ${i + 1} of ${usable.length}`);
  }
  setProgress(ui.bulkProgress, ui.bulkProgressBar, ui.bulkProgressLabel, 0.99, 'Packing…');
  const zip = await makeZip(entries);
  setProgress(ui.bulkProgress, ui.bulkProgressBar, ui.bulkProgressLabel, null);
  downloadBlob(zip, 'blurred-photos.zip');
  toast(`${entries.length} photos saved.`);
}

// ---------------------------------------------------------------- video flow

async function openVideo(file) {
  const { isWebCodecsSupported, analyzeVideo, transcodeForAnalysis } = await import('../video/pipeline.js');
  if (!isWebCodecsSupported()) {
    toast('This browser can’t process video yet. Chrome, Edge or Safari 17+ will work.', true);
    return;
  }

  clearStage();
  show(ui.workspace);
  state.mode = 'video';
  ui.fileName.textContent = file.name;
  ui.transport.hidden = false;
  setBulkNav(null);
  setPreview(false);

  const el = document.createElement('video');
  el.src = URL.createObjectURL(file);
  el.muted = true;
  el.playsInline = true;
  el.preload = 'auto';
  // Waits for decodable data, not just metadata. `loadedmetadata` only guarantees dimensions, so
  // painting on it drew an empty frame — the preview came up solid black and stayed that way until
  // the user happened to scrub.
  await new Promise((res, rej) => {
    const ok = () => { if (el.readyState >= 2) { cleanup(); res(); } };
    const fail = () => { cleanup(); rej(new Error('That video could not be opened in this browser.')); };
    const cleanup = () => {
      el.removeEventListener('loadeddata', ok);
      el.removeEventListener('canplay', ok);
      el.removeEventListener('error', fail);
    };
    el.addEventListener('loadeddata', ok);
    el.addEventListener('canplay', ok);
    el.addEventListener('error', fail);
    el.load();
  });
  // Repaint whenever new pixels land, so seeking and buffering both keep the canvas honest.
  el.addEventListener('seeked', () => paintVideoFrame());
  el.addEventListener('loadeddata', () => paintVideoFrame());
  bindPlaybackEvents(el);

  state.video = { file, el, regions: [], duration: el.duration, meta: null, detections: null };
  state.renderer = state.renderer || new BlurRenderer(ui.view);

  showLoader('Preparing video…');
  state.abort = new AbortController();
  // Detection runs on a re-encoded copy, not the raw decode, when the source is large enough that
  // it would matter — see `transcodeForAnalysis`'s own doc for why a canvas resize of a 4K frame
  // isn't a substitute for this. The original `file` above is untouched and is what preview and
  // export both keep using; only detection's input changes.
  const analysisSource = await transcodeForAnalysis(file, {
    signal: state.abort.signal,
    onProgress: (p) => showLoader('Preparing video…', p * 0.4),
  });
  showLoader('Tracking faces through the video…', 0.4);
  const { regions, meta, detections } = await analyzeVideo(analysisSource, {
    signal: state.abort.signal,
    onProgress: (p) => showLoader('Tracking faces through the video…', 0.4 + p * 0.6),
  });
  hideLoader();

  state.video.regions = regions;
  state.video.meta = meta;
  state.video.detections = detections;

  ensureEditor();
  state.editor.setRegions(regions);
  if (regions.length === 1) state.editor.select(regions[0].id);
  renderChips();
  // A nudge onto a real frame: some browsers hold the first frame back until a seek occurs.
  try { el.currentTime = Math.min(0.05, (el.duration || 1) / 2); } catch { /* ignore */ }
  updateExportEstimate();
  drawConfidence();
  refreshVisibility();
  refreshFullFrameHint();
  paintVideoFrame();
  requestAnimationFrame(paintVideoFrame);

  if (regions.length === 0) toast('No faces tracked — you can still add blurs by hand.');
}

/**
 * Draws one frame of the preview: the video image, with the blur resolved for that image.
 *
 * `atTime` matters more than it looks. `el.currentTime` is the *playback clock*, not the
 * timestamp of the frame currently on screen — the clock keeps advancing while a decoded frame is
 * held up for display, and on a large high-framerate source the decoder runs behind it by a
 * frame or several. Resolving the blur from the clock therefore covers where the face will be
 * shortly, over a picture that has not got there yet: the blur and the face visibly disagree, and
 * they disagree more the heavier the file. That is why this only ever showed up on 4K60 footage
 * and never on photos or small clips.
 *
 * Callers that know the true timestamp of the image being drawn pass it. `currentTime` is the
 * fallback for the paths where nothing better exists (a paused repaint, a seek that has landed),
 * and there it is correct, because a stationary picture and the clock agree.
 */
function paintVideoFrame(atTime) {
  const v = state.video;
  if (!v || v.el.readyState < 2) return;
  recordFollowSample();
  const t = Number.isFinite(atTime) ? atTime : v.el.currentTime;
  state.renderer.render(v.el, activeRegions(t));

  const map = new Map();
  for (const r of v.regions) {
    const res = r.keyframes?.length ? resolveAt(r, t) : { box: r.box, hidden: false };
    if (res && !res.hidden) map.set(r.id, res.box);
  }
  state.editor.setResolved(map, t);

  ui.scrub.value = String(Math.round((t / Math.max(0.01, v.duration)) * 1000));
  ui.timeLabel.textContent = formatTime(t);
  if (!v.el.paused) return;
  refreshVisibility();
}

function formatTime(s) {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

/**
 * Drives the preview during playback.
 *
 * `requestVideoFrameCallback` is used where available because it fires once per *decoded video
 * frame*, which is precisely the event this needs. The previous loop hung off
 * `requestAnimationFrame`, which is tied to compositing rather than to the video, and when it does
 * not fire the result is the worst possible symptom: the element plays, the button correctly reads
 * ⏸, and the picture sits frozen — so it looks like playback is broken when it is only the drawing
 * that stopped.
 *
 * `timeupdate` is kept as a backstop for the same reason; it keeps ticking when frame callbacks do
 * not, so the preview can be stale but never stuck.
 */
let frameHandle = null;
let frameHandleKind = null;
/** When a frame callback last painted, so the backstop can tell "throttled" from "keeping up". */
let lastFramePaintAt = 0;

function stopLoop() {
  const el = state.video?.el;
  if (frameHandle === null) return;
  if (frameHandleKind === 'video' && el?.cancelVideoFrameCallback) el.cancelVideoFrameCallback(frameHandle);
  else if (frameHandleKind === 'raf') cancelAnimationFrame(frameHandle);
  frameHandle = null; frameHandleKind = null;
}

function startLoop() {
  const el = state.video?.el;
  if (!el || frameHandle !== null) return;

  // Paint once straight away, so the first frame never waits on a callback.
  paintVideoFrame();

  if (typeof el.requestVideoFrameCallback === 'function') {
    // `metadata.mediaTime` is the presentation timestamp of the frame that was just composited —
    // the one thing on offer that describes the picture rather than the clock. Painting the blur
    // from it is what keeps the two in step under decode load.
    const step = (_now, metadata) => {
      lastFramePaintAt = performance.now();
      paintVideoFrame(metadata?.mediaTime);
      frameHandle = (el.paused || el.ended) ? null : el.requestVideoFrameCallback(step);
      frameHandleKind = frameHandle === null ? null : 'video';
    };
    frameHandle = el.requestVideoFrameCallback(step);
    frameHandleKind = 'video';
  } else {
    const step = () => {
      paintVideoFrame();
      frameHandle = (el.paused || el.ended) ? null : requestAnimationFrame(step);
      frameHandleKind = frameHandle === null ? null : 'raf';
    };
    frameHandle = requestAnimationFrame(step);
    frameHandleKind = 'raf';
  }
}

async function exportVideoFlow() {
  const { exportVideo } = await import('../video/pipeline.js');
  state.abort = new AbortController();
  setProgress(ui.progress, ui.progressBar, ui.progressLabel, 0, 'Rendering…');
  try {
    const blob = await exportVideo(state.video.file, state.video.regions, {
      maxHeight: Number(ui.exportRes.value) || 0,
      quality: ui.exportQuality.value,
      signal: state.abort.signal,
      onProgress: (p) => setProgress(ui.progress, ui.progressBar, ui.progressLabel, p, `Rendering… ${Math.round(p * 100)}%`),
    });
    downloadBlob(blob, outputName(state.video.file.name, 'mp4').replace(/\.mp4$/, '.mp4'));
    toast('Video saved.');
  } finally {
    setProgress(ui.progress, ui.progressBar, ui.progressLabel, null);
  }
}

// ---------------------------------------------------------------- wiring

function guard(fn) {
  return async (...args) => {
    try { await fn(...args); }
    catch (err) {
      if (err?.name === 'AbortError') return;
      console.error(err);
      hideLoader();
      toast(err?.message || 'Something went wrong.', true);
      setProgress(ui.progress, ui.progressBar, ui.progressLabel, null);
      setProgress(ui.bulkProgress, ui.bulkProgressBar, ui.bulkProgressLabel, null);
    }
  };
}

/**
 * Routes a dropped selection by inspecting the files, rather than making the user pick a mode
 * first. One target, and the app works out what it was given.
 */
const handleFiles = guard(async (files) => {
  const list = [...files];
  if (list.length === 0) return;

  const video = list.find((f) => f.type.startsWith('video/') || /\.(mp4|mov|m4v)$/i.test(f.name));
  if (video) return openVideo(video);

  if (list.length === 1) return openPhoto(list[0]);

  // Batches are where the paywall is intended to sit. Gating happens here, once, because every
  // route into a batch passes through this point — including "Add more" and a multi-file drop.
  if (!canUseBulk(list.length)) return;
  return openBulk(list);
});

/**
 * Explains what is behind the paywall, in terms of what the user was just trying to do.
 *
 * Named for the attempted action rather than shown as a generic wall, because "batching twelve
 * photos is premium" is a fact someone can act on, while "upgrade for more features" is not.
 */
function showUpgrade(why) {
  ui.upgradeWhy.textContent = why;
  ui.upgradeDialog.hidden = false;
}
function closeUpgrade() { ui.upgradeDialog.hidden = true; }

ui.upgradeLater.addEventListener('click', closeUpgrade);
ui.upgradeDialog.addEventListener('click', (e) => { if (e.target === ui.upgradeDialog) closeUpgrade(); });

/** Whether this user may run a batch. */
function canUseBulk(count) {
  if (hasPremium()) return true;
  showUpgrade(`Blurring ${count} photos at once is a Premium feature. One photo at a time is always free.`);
  return false;
}

/**
 * Holds the export dialog to what the plan allows.
 *
 * The restricted options stay in the list rather than being removed. Someone who cannot yet export
 * 4K should be able to see that 4K exists — a menu that quietly omits it reads as a missing feature
 * rather than a locked one.
 */
function applyExportLimits() {
  const premium = hasPremium();
  for (const opt of ui.exportRes.options) {
    const edge = Number(opt.value);
    // "Original" is unbounded, so it is restricted too unless the source is already small.
    const locked = !premium && (edge === 0 || edge > FREE_MAX_EXPORT_EDGE);
    opt.classList.toggle('locked', locked);
    opt.textContent = opt.textContent.replace(/ — Premium$/, '') + (locked ? ' — Premium' : '');
  }
  for (const opt of ui.exportQuality.options) {
    const locked = !premium && !FREE_QUALITIES.has(opt.value);
    opt.classList.toggle('locked', locked);
    opt.textContent = opt.textContent.replace(/ — Premium$/, '') + (locked ? ' — Premium' : '');
  }
  if (!premium) {
    const edge = Number(ui.exportRes.value);
    if (edge === 0 || edge > FREE_MAX_EXPORT_EDGE) ui.exportRes.value = String(FREE_MAX_EXPORT_EDGE);
    if (!FREE_QUALITIES.has(ui.exportQuality.value)) ui.exportQuality.value = 'standard';
  }
}

const dropAll = $('dropAll');
dropAll.addEventListener('click', () => ui.filePhotos.click());
ui.filePhotos.addEventListener('change', (e) => { handleFiles(e.target.files); e.target.value = ''; });

dropAll.addEventListener('dragover', (e) => { e.preventDefault(); dropAll.classList.add('hot'); });
dropAll.addEventListener('dragleave', () => dropAll.classList.remove('hot'));
dropAll.addEventListener('drop', (e) => {
  e.preventDefault(); dropAll.classList.remove('hot');
  handleFiles(e.dataTransfer.files);
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());

ui.exportRes.addEventListener('change', updateExportEstimate);
ui.exportQuality.addEventListener('change', updateExportEstimate);
ui.fullFrame.addEventListener('change', () => {
  snapshotRegions();
  setFullFrame(ui.fullFrame.checked);

  if (ui.fullFrame.checked && state.mode === 'video') {
    const v = state.video;
    const t = v?.el?.currentTime ?? 0;
    const region = currentRegions().find((r) => r.id === FULL_FRAME_ID);

    // Starts where the playhead is, not at the top of the clip. Someone who has scrubbed to the
    // moment they want covered has already said where it begins; making them cover everything and
    // then trim the front off is asking them to say it twice.
    if (region && t > 0.25) {
      region.visibility = [{ time: 0, hidden: true }, { time: t, hidden: false }];
    }

    // Selected on the way in, so the controls below already point at what was just switched on.
    state.editor?.select(FULL_FRAME_ID);
    renderChips();
    refreshVisibility();
    drawConfidence();
    toast(t > 0.25
      ? `Covering from ${fmt(t)} — use “Start blurring from here” to begin it earlier.`
      : 'Covering the whole clip — use Visibility to limit it to a section.');
  }
});

/**
 * Records the path of a face by having the user trace it while the clip crawls past.
 *
 * This is the answer to the case an offset can never handle: when tracking loses someone who is
 * *moving*, a single correction fits one instant of that movement, so the fix has to be repeated
 * along the whole motion. A traced path fits the movement because it is the movement.
 *
 * Playback is slowed rather than paused so the recording is made against real motion — the user
 * watches where the face goes and follows it, instead of guessing at stills. Positions are stamped
 * with video time, not wall-clock, so the result lines up with the footage whatever rate it played.
 */
const FOLLOW_RATE = 0.25;
let follow = null;

/**
 * Ends a recording. `commit` false discards it and rewinds the undo entry taken when it began.
 */
function stopFollow(commit) {
  if (!follow) return;
  const { region, segment, samples, onMove, onUp, onDown, prevRate } = follow;
  window.removeEventListener('pointermove', onMove);
  window.removeEventListener('pointerup', onUp);
  ui.stage.removeEventListener('pointerdown', onDown);
  ui.stage.classList.remove('following');
  if (state.editor) state.editor.followMode = false;

  const v = state.video;
  if (v) { v.el.pause(); v.el.playbackRate = prevRate; }

  const usable = commit && samples.length > 2
    && (samples[samples.length - 1].time - samples[0].time) > 0.2;

  if (!usable) {
    // Detach the live path and drop the history entry, so an abandoned attempt leaves no trace.
    const at = region.manualSegments.indexOf(segment);
    if (at >= 0) region.manualSegments.splice(at, 1);
    undoStack.pop();
    refreshUndoButton();
    if (commit) toast('Too short to record — hold and follow the face as it plays.', true);
  } else {
    const secs = samples[samples.length - 1].time - samples[0].time;
    toast(`Recorded ${secs.toFixed(1)}s of following ${region.label}.`);
  }

  follow = null;
  ui.followBtn.textContent = 'Follow the face';
  paintVideoFrame(); drawConfidence(); refreshVisibility();
}

/**
 * Records the path of a face by having the user trace it while the clip crawls past.
 *
 * This answers the case an offset never can: when tracking loses someone who is *moving*, one
 * correction fits one instant of that movement, so the fix has to be repeated along the whole
 * motion. A traced path fits the movement because it is the movement.
 *
 * The recorded path is attached to the region *as it is drawn*, not on release. Collecting samples
 * privately and applying them at the end meant the blur carried on obeying its old keyframes while
 * the user dragged — it visibly pulled away toward where tracking wanted it, which made following
 * anything impossible.
 */
function startFollow() {
  const v = state.video;
  const region = state.editor?.selected;
  if (!v || !region) return;

  snapshotRegions();

  const samples = [];
  const segment = { samples, blendOut: 0.5, sizeScale: 1 };
  region.manualSegments = region.manualSegments || [];
  region.manualSegments.push(segment);

  ui.stage.classList.add('following');
  state.editor.followMode = true;
  ui.followBtn.textContent = 'Cancel';

  const onMove = (e) => { if (follow) follow.pointer = { x: e.clientX, y: e.clientY }; };
  const onUp = () => stopFollow(true);
  const onDown = (e) => {
    if (!follow || follow.down) return;
    follow.down = true;
    follow.pointer = { x: e.clientX, y: e.clientY };
    recordFollowSample();
    v.el.playbackRate = FOLLOW_RATE;
    v.el.play().catch(() => {});
    e.preventDefault();
  };

  follow = { region, segment, samples, onMove, onUp, onDown, down: false,
             pointer: null, lastTime: -1, prevRate: v.el.playbackRate };
  ui.stage.addEventListener('pointerdown', onDown);
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  toast(`Hold on ${region.label} and follow it as the clip plays slowly.`);
}

/**
 * Takes one sample per rendered frame rather than per pointer event.
 *
 * Pointer events fire on movement, so holding still while the subject moved recorded nothing, and
 * flicking fast recorded a burst at almost the same instant. Sampling with the frames gives an even
 * path along the video's own timeline, which is what the interpolation between samples expects.
 */
function recordFollowSample() {
  if (!follow || !follow.down || !follow.pointer) return;
  const v = state.video;
  const r = state.editor?.canvasRect();
  if (!v || !r || !r.width) return;

  const t = v.el.currentTime;
  if (t <= follow.lastTime) return;
  follow.lastTime = t;

  const { x, y } = follow.pointer;
  follow.samples.push({
    time: t,
    center: { x: clamp01((x - r.pageLeft) / r.width), y: clamp01((y - r.pageTop) / r.height) },
    // Dragging off the edge of the picture records the subject leaving shot, rather than making
    // that a separate decision the user has to remember to express.
    hidden: x < r.pageLeft || x > r.pageLeft + r.width || y < r.pageTop || y > r.pageTop + r.height,
  });
}

function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

ui.followBtn.addEventListener('click', () => {
  if (follow) { stopFollow(false); return; }

  // Requiring a selection first made this a two-step action with no hint of the first step. When
  // there is only one blur there is nothing to choose, so choose it; when there are several, say so
  // and light up the chips rather than sitting disabled and silent.
  if (!state.editor?.selected) {
    const list = currentRegions().filter((r) => r.enabled !== false);
    if (list.length === 1) {
      state.editor.select(list[0].id);
      renderChips();
      refreshVisibility();
    } else if (list.length > 1) {
      toast('Which blur? Pick one above, then Follow.');
      ui.faceChips.classList.add('asking');
      setTimeout(() => ui.faceChips.classList.remove('asking'), 1600);
      return;
    } else {
      return;
    }
  }
  startFollow();
});

ui.hideFromBtn.addEventListener('click', () => {
  const sel = state.editor?.selected;
  const v = state.video;
  if (!sel || !v) return;
  const t = v.el.currentTime;
  const on = visibleAt(sel, t);
  snapshotRegions();
  setVisibilityFrom(sel, t, on);
  toast(on
    ? `${sel.label} stops being blurred from ${fmt(t)}.`
    : `${sel.label} is blurred again from ${fmt(t)}.`);
  paintVideoFrame(); drawConfidence(); refreshVisibility(); renderChips();
});

ui.undoBtn.addEventListener('click', undo);
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
    if (ui.workspace.hidden) return;
    e.preventDefault();
    undo();
  }
});

ui.previewBtn.addEventListener('click', () => {
  setPreview(ui.overlay.hidden !== true ? true : false);
});
document.addEventListener('keydown', (e) => {
  // Space is the universal play/pause. Prevented from also scrolling the page, and ignored while a
  // control has focus so it does not fight a checkbox or a slider.
  if (e.code !== 'Space' && e.key !== ' ') return;
  if (/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(e.target.tagName)) return;
  if (ui.workspace.hidden || state.mode !== 'video') return;
  const v = state.video?.el;
  if (!v) return;
  e.preventDefault();
  if (v.paused) v.play().catch(() => {}); else v.pause();
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'p' && e.key !== 'P') return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  if (ui.workspace.hidden) return;
  setPreview(ui.overlay.hidden !== true);
});

$('addRegionBtn').addEventListener('click', () => {
  setPreview(false);
  state.editor?.startDraw();
  toast('Drag on the picture to place a blur.');
});

$('rescanBtn').addEventListener('click', guard(async () => {
  if (state.mode === 'photo' && state.photo) {
    const det = await detector();
    const dets = await det.detect(state.photo.bitmap, { thorough: true });
    const manual = state.photo.regions.filter((r) => r.manual);
    state.photo.regions = [...regionsFromDetections(dets), ...manual];
    state.editor.setRegions(state.photo.regions);
    repaint(); renderChips();
    toast(`Found ${dets.length} face${dets.length === 1 ? '' : 's'}.`);
  }
}));

for (const b of document.querySelectorAll('#styleGroup button')) {
  b.addEventListener('click', () => {
    applyToRegions((r) => { r.style = b.dataset.style; });
    for (const other of document.querySelectorAll('#styleGroup button')) other.classList.toggle('on', other === b);
    if (state.mode === 'video') paintVideoFrame();
  });
}

ui.strength.addEventListener('input', () => {
  ui.strengthVal.textContent = `${ui.strength.value}%`;
  applyToRegions((r) => { r.intensity = ui.strength.value / 100; });
  if (state.mode === 'video') paintVideoFrame();
});
ui.feather.addEventListener('input', () => {
  ui.featherVal.textContent = `${ui.feather.value}%`;
  applyToRegions((r) => { r.feather = ui.feather.value / 100; });
  if (state.mode === 'video') paintVideoFrame();
});
ui.shapeRect.addEventListener('change', () => {
  applyToRegions((r) => { r.shape = ui.shapeRect.checked ? 'rect' : 'ellipse'; });
  state.editor?.layout();
  if (state.mode === 'video') paintVideoFrame();
});

// The button asks; the element decides. Reading `paused` straight after calling `play()` was the
// bug — playback starts asynchronously, so the check ran while it was still paused, the draw loop
// exited immediately and the button flipped back to ▶. Listening to the element's own events means
// the control stays truthful no matter what else moves the playhead, scrubbing included.
ui.playBtn.addEventListener('click', () => {
  const v = state.video?.el;
  if (!v) return;
  if (v.paused) {
    v.play().catch((err) => {
      // Surfaced rather than swallowed: a rejected play() is the difference between "nothing
      // happened" and knowing why.
      toast(err?.message || 'This video could not be played.', true);
      ui.playBtn.textContent = '▶';
    });
  } else {
    v.pause();
  }
});

function bindPlaybackEvents(el) {
  el.addEventListener('play', () => { ui.playBtn.textContent = '⏸'; startLoop(); });
  el.addEventListener('playing', () => { ui.playBtn.textContent = '⏸'; startLoop(); });
  el.addEventListener('pause', () => { ui.playBtn.textContent = '▶'; stopLoop(); });
  el.addEventListener('ended', () => { ui.playBtn.textContent = '▶'; stopLoop(); });
  // Backstop: keeps the picture moving even where frame callbacks are throttled or absent.
  //
  // It only steps in once the frame callbacks have actually gone quiet. `timeupdate` fires off the
  // playback clock and so can only ever paint at clock time, which is the very mismatch
  // `paintVideoFrame` exists to avoid — running it *alongside* healthy frame callbacks would
  // reintroduce the stale-frame blur several times a second while the real fix looked fine. A
  // stale picture is the acceptable cost of never showing a stuck one; a wrong one is not.
  el.addEventListener('timeupdate', () => {
    if (el.paused) return;
    if (performance.now() - lastFramePaintAt < 250) return;
    paintVideoFrame();
  });
}

ui.scrub.addEventListener('input', () => {
  const v = state.video;
  if (!v) return;
  v.el.currentTime = (ui.scrub.value / 1000) * v.duration;
  // No immediate repaint here. Setting `currentTime` updates the property instantly, but the
  // decoded video *image* does not — seeking is asynchronous, and on a large source with sparse
  // keyframes it can take a noticeable moment to actually land. Painting right away drew the blur
  // at the new (correct) target time over the still-old video frame: the region math is pure
  // arithmetic and has nothing to wait on, so it always won and the picture always lost, which
  // looked exactly like the blur running ahead of the face. `seeked`, wired up elsewhere, repaints
  // once the frame the browser actually has matches the time being asked for — frame and blur move
  // together or not at all, never one without the other.
});

function openExportDialog() {
  applyExportLimits();
  updateExportEstimate();
  ui.exportDialog.hidden = false;
  ui.exportConfirm.focus();
}
function closeExportDialog() { ui.exportDialog.hidden = true; }

ui.exportCancel.addEventListener('click', closeExportDialog);
ui.exportDialog.addEventListener('click', (e) => { if (e.target === ui.exportDialog) closeExportDialog(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !ui.exportDialog.hidden) closeExportDialog();
});

ui.exportConfirm.addEventListener('click', guard(async () => {
  // Checked at the moment of committing, not only when the menu was drawn — the selection could
  // have been changed by other means in between.
  if (!hasPremium()) {
    const edge = Number(ui.exportRes.value);
    if (edge === 0 || edge > FREE_MAX_EXPORT_EDGE) {
      closeExportDialog();
      showUpgrade('Exporting above 720p is a Premium feature. 720p is always free.');
      return;
    }
    if (!FREE_QUALITIES.has(ui.exportQuality.value)) {
      closeExportDialog();
      showUpgrade('High quality export is a Premium feature.');
      return;
    }
  }
  closeExportDialog();
  ui.exportBtn.disabled = true;
  try { await exportVideoFlow(); } finally { ui.exportBtn.disabled = false; }
}));

ui.exportBtn.addEventListener('click', guard(async () => {
  if (state.photo?.bulkIndex !== undefined && state.photo?.bulkIndex !== null) {
    leaveBulkItem();
    return;
  }
  // Video gets a confirmation step, because size and quality are decisions worth seeing before
  // committing to a long encode. A photo has nothing to decide, so it just exports.
  if (state.mode === 'video') { openExportDialog(); return; }
  ui.exportBtn.disabled = true;
  try { await exportPhoto(); } finally { ui.exportBtn.disabled = false; }
}));

ui.bulkPrev.addEventListener('click', guard(async () => {
  const i = state.photo?.bulkIndex;
  if (i > 0) { commitBulkEdit(); await openBulkItem(i - 1); }
}));
ui.bulkNext.addEventListener('click', guard(async () => {
  const i = state.photo?.bulkIndex;
  if (i < state.jobs.length - 1) { commitBulkEdit(); await openBulkItem(i + 1); }
}));

$('bulkExport').addEventListener('click', guard(async () => {
  const btn = $('bulkExport');
  btn.disabled = true;
  try { await exportBulk(); } finally { btn.disabled = false; }
}));
$('bulkAddMore').addEventListener('click', () => ui.filePhotos.click());

$('backBtn').addEventListener('click', () => {
  // Inside a batch this is "back to the grid", not "throw the batch away".
  if (state.photo?.bulkIndex !== undefined && state.photo?.bulkIndex !== null) {
    leaveBulkItem();
    return;
  }
  resetToStart();
});
$('bulkBack').addEventListener('click', resetToStart);

function resetToStart() {
  state.abort?.abort();
  if (state.video?.el) { state.video.el.pause(); URL.revokeObjectURL(state.video.el.src); }
  stopLoop();
  ui.playBtn.textContent = '▶';
  state.photo?.bitmap?.close?.();
  for (const job of state.jobs) job.thumb?.close?.();
  state.photo = null; state.video = null; state.jobs = [];
  clearStage();
  ui.bulkGrid.innerHTML = '';
  setBulkNav(null);
  hideLoader();
  show(ui.start);
}

// Warm the model as soon as the page is idle. The first scan is otherwise the slowest thing the
// user ever experiences, and it happens at the exact moment they are deciding whether this works.
if ('requestIdleCallback' in window) requestIdleCallback(() => detector().catch(() => {}), { timeout: 4000 });
