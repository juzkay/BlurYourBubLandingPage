/**
 * Export helpers.
 *
 * Re-encoding through a canvas is what strips EXIF, and that is a feature, not a side effect: a
 * blurred photo that still carries the GPS coordinates of the house it was taken in has not
 * actually been made safe to post. The competitor's pitch stops at the face; this doesn't.
 */

const MIME = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/**
 * @param {HTMLCanvasElement|OffscreenCanvas} canvas
 * @param {{format?: 'jpeg'|'png'|'webp', quality?: number}} opts
 */
export async function canvasToBlob(canvas, { format = 'jpeg', quality = 0.92 } = {}) {
  const type = MIME[format] || MIME.jpeg;
  if (typeof canvas.convertToBlob === 'function') {
    return canvas.convertToBlob({ type, quality });
  }
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Export failed.'))), type, quality);
  });
}

/** Suggests an output name that makes it obvious which file is the safe one to share. */
export function outputName(original, format = 'jpeg') {
  const base = (original || 'image').replace(/\.[^.]+$/, '');
  const ext = format === 'jpeg' ? 'jpg' : format;
  return `${base}-blurred.${ext}`;
}

/** @param {Blob} blob */
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoked on the next turn of the event loop rather than immediately: revoking synchronously
  // cancels the download in some browsers before it has started reading.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
