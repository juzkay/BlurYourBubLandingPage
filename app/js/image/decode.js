/**
 * Image decoding.
 *
 * Two things here exist purely because the audience is iPhone owners:
 *
 * - **HEIC.** It is the default capture format on every modern iPhone, and Chrome and Firefox
 *   cannot decode it natively. Without a fallback the app would reject the exact files most of its
 *   users are trying to blur. Safari can decode it, so the heavy decoder is loaded only when the
 *   browser actually fails.
 * - **EXIF orientation.** Phone photos are routinely stored rotated with an orientation flag.
 *   Detecting on an unrotated buffer means looking for upright faces in a sideways picture, which
 *   finds nothing. `imageOrientation: 'from-image'` bakes the rotation in before anything else
 *   sees the pixels, so the whole pipeline can assume every image is upright.
 */

const HEIC_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heim', 'heis'];

/** @param {ArrayBuffer} buf */
function isHeic(buf) {
  const b = new Uint8Array(buf, 0, Math.min(32, buf.byteLength));
  if (b.length < 12) return false;
  // ISO-BMFF: [size:4]['ftyp'][major_brand:4]
  if (!(b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70)) return false;
  const brand = String.fromCharCode(b[8], b[9], b[10], b[11]).toLowerCase();
  return HEIC_BRANDS.includes(brand);
}

/**
 * HEIC decoding.
 *
 * Safari decodes HEIC natively, so `createImageBitmap` above already succeeds there and none of
 * this runs. Chrome and Firefox cannot, and libheif is the only real option — hence the
 * `unsafe-eval` allowance documented in the page's CSP.
 *
 * The self-contained bundle is used rather than the split build so the WebAssembly arrives inside
 * the module. The split build fetches its `.wasm` separately and aborts with an empty error message
 * when that path is wrong, which is a miserable thing to diagnose.
 */
let heifReady = null;
function loadHeif() {
  if (heifReady) return heifReady;
  heifReady = (async () => {
    const mod = await import('../../vendor/heif/libheif-bundle.mjs');
    const factory = mod.default;
    if (typeof factory !== 'function') throw new Error('The HEIC decoder did not load.');
    let lib = factory();
    if (lib && typeof lib.then === 'function') lib = await lib;
    if (lib && lib.ready && typeof lib.ready.then === 'function') { try { await lib.ready; } catch { /* already up */ } }
    if (!lib || typeof lib.HeifDecoder !== 'function') throw new Error('The HEIC decoder failed to start.');
    return lib;
  })().catch((err) => { heifReady = null; throw err; });
  return heifReady;
}

async function decodeHeic(buf) {
  const libheif = await loadHeif();
  const decoder = new libheif.HeifDecoder();
  const images = decoder.decode(new Uint8Array(buf));
  if (!images || images.length === 0) throw new Error('This HEIC file could not be read.');

  const img = images[0];
  const width = img.get_width(), height = img.get_height();
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d');
  const imageData = ctx.createImageData(width, height);
  await new Promise((resolve, reject) => {
    img.display(imageData, (out) => (out ? resolve(out) : reject(new Error('HEIC decode failed.'))));
  });
  ctx.putImageData(imageData, 0, 0);
  return createImageBitmap(canvas);
}

/**
 * @param {File|Blob} file
 * @param {{maxEdge?: number}} opts `maxEdge` caps the working resolution. Detection is unaffected
 *   by it — boxes are normalized — so this only trades editor responsiveness against nothing.
 * @returns {Promise<{bitmap: ImageBitmap, width: number, height: number}>}
 */
export async function decodeImage(file, { maxEdge = 0 } = {}) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch (err) {
    const buf = await file.arrayBuffer();
    if (!isHeic(buf)) throw new Error('That file is not an image this browser can open.');
    bitmap = await decodeHeic(buf);
  }

  if (maxEdge > 0 && Math.max(bitmap.width, bitmap.height) > maxEdge) {
    const scale = maxEdge / Math.max(bitmap.width, bitmap.height);
    const w = Math.round(bitmap.width * scale), h = Math.round(bitmap.height * scale);
    const resized = await createImageBitmap(bitmap, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
    bitmap.close();
    bitmap = resized;
  }

  return { bitmap, width: bitmap.width, height: bitmap.height };
}

/** Cheap thumbnail for grids, so a bulk batch never holds full-size decodes. */
export async function makeThumbnail(source, maxEdge = 320) {
  const scale = Math.min(1, maxEdge / Math.max(source.width, source.height));
  return createImageBitmap(source, {
    resizeWidth: Math.max(1, Math.round(source.width * scale)),
    resizeHeight: Math.max(1, Math.round(source.height * scale)),
    resizeQuality: 'medium',
  });
}
