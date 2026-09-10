/**
 * MP4 demuxing via mp4box.js.
 *
 * mp4box ships as a UMD global rather than an ES module, so it is injected lazily and only when a
 * video is actually opened — there is no reason for someone blurring a photo to pay 144KB for it.
 */

/** Slice size used when feeding a file to the parser. */
const READ_CHUNK_BYTES = 8 * 1024 * 1024;

let ready = null;
function loadMP4Box() {
  if (ready) return ready;
  ready = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = new URL('../../vendor/mp4/mp4box.all.min.js', import.meta.url).href;
    s.onload = () => resolve(globalThis.MP4Box);
    s.onerror = () => reject(new Error('Could not load the video reader.'));
    document.head.appendChild(s);
  });
  return ready;
}

/** avcC/hvcC box serialized as the `description` a VideoDecoder config needs. */
function codecDescription(track, file) {
  const trak = file.getTrackById(track.id);
  for (const entry of trak.mdia.minf.stbl.stsd.entries) {
    const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
    if (!box) continue;
    // mp4box's bundle publishes DataStream as its own global rather than hanging it off MP4Box,
    // which exports only `createFile`. Both spellings are accepted here so a future build of the
    // library moving it under the namespace doesn't break demuxing.
    const DataStream = globalThis.DataStream || globalThis.MP4Box?.DataStream;
    if (!DataStream) throw new Error('The video reader failed to load correctly.');
    const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
    box.write(stream);
    // The first 8 bytes are the box header, which the codec config must not include.
    return new Uint8Array(stream.buffer, 8);
  }
  return undefined;
}

/**
 * @typedef {object} DemuxResult
 * @property {object} video track info + decoder config
 * @property {object|null} audio track info + decoder config
 * @property {(onVideo: (s:any)=>void, onAudio: ((s:any)=>void)|null) => Promise<void>} readSamples
 */

/**
 * Opens a file and reports its tracks. Samples are pulled separately so the caller controls
 * backpressure — a 4K clip's frames must not all be resident at once.
 * @param {File|Blob} file
 */
export async function openMP4(file) {
  const MP4Box = await loadMP4Box();
  const mp4 = MP4Box.createFile();

  const info = await new Promise((resolve, reject) => {
    mp4.onError = (e) => reject(new Error('This video could not be read: ' + e));
    mp4.onReady = resolve;
    (async () => {
      // Fed in slices rather than as one buffer.
      //
      // `file.arrayBuffer()` on a multi-gigabyte video asks the browser for one contiguous
      // allocation of the whole thing, and when that fails it does not fail politely — it surfaces
      // as NotReadableError, whose wording blames file permissions and sends you looking in
      // entirely the wrong place. Slices also let a large file start parsing before it has all
      // been read.
      for (let offset = 0; offset < file.size; offset += READ_CHUNK_BYTES) {
        const slice = file.slice(offset, Math.min(offset + READ_CHUNK_BYTES, file.size));
        let buf;
        try {
          buf = await slice.arrayBuffer();
        } catch (err) {
          throw new Error('This file could not be read. If it came from iCloud or another synced '
            + 'folder, make sure it is downloaded locally, then try again.');
        }
        buf.fileStart = offset;
        mp4.appendBuffer(buf);
      }
      mp4.flush();
    })().catch(reject);
  });

  const vTrack = info.videoTracks?.[0];
  if (!vTrack) throw new Error('That file has no video track.');
  const aTrack = info.audioTracks?.[0] || null;

  const video = {
    id: vTrack.id,
    codec: vTrack.codec,
    width: vTrack.video.width,
    height: vTrack.video.height,
    timescale: vTrack.timescale,
    durationSeconds: vTrack.duration / vTrack.timescale,
    nbSamples: vTrack.nb_samples,
    fps: vTrack.nb_samples / (vTrack.duration / vTrack.timescale),
    // Rotation lives in the track matrix. Ignoring it is the classic way to ship a pipeline that
    // detects nothing on portrait phone video, because the coded frame is landscape.
    matrix: vTrack.matrix,
    description: codecDescription(vTrack, mp4),
  };

  const audio = aTrack ? {
    id: aTrack.id,
    codec: aTrack.codec,
    sampleRate: aTrack.audio.sample_rate,
    channels: aTrack.audio.channel_count,
    timescale: aTrack.timescale,
    description: codecDescription(aTrack, mp4),
  } : null;

  async function readSamples(onVideo, onAudio) {
    return new Promise((resolve, reject) => {
      let pending = onAudio && audio ? 2 : 1;
      mp4.onError = (e) => reject(new Error(String(e)));
      mp4.onSamples = (id, _user, samples) => {
        const sink = id === video.id ? onVideo : onAudio;
        if (sink) for (const s of samples) sink(s);
        const track = id === video.id ? video : audio;
        if (samples.length && samples[samples.length - 1].number >= (track.nbSamples ?? Infinity) - 1) {
          if (--pending <= 0) resolve();
        }
      };
      mp4.setExtractionOptions(video.id, null, { nbSamples: 30 });
      if (onAudio && audio) mp4.setExtractionOptions(audio.id, null, { nbSamples: 100 });
      mp4.start();
      // mp4box has already been handed the whole file, so extraction completes synchronously
      // inside start(). The pending counter above resolves first when sample counts are known;
      // this is the belt-and-braces path for files whose sample numbering is unusual.
      queueMicrotask(() => resolve());
    });
  }

  return { video, audio, readSamples, file: mp4 };
}

/** Degrees of rotation encoded in the track matrix, normalized to 0/90/180/270. */
export function rotationFromMatrix(matrix) {
  if (!matrix) return 0;
  // mp4box reports the 3x3 matrix as fixed-point 16.16 values.
  const a = matrix[0] / 65536, b = matrix[1] / 65536;
  const deg = Math.round(Math.atan2(b, a) * 180 / Math.PI);
  return ((deg % 360) + 360) % 360;
}
