// Encodes rendered frames to an MP4 in the browser (WebCodecs + mp4-muxer).
import { Muxer, ArrayBufferTarget } from '../vendor/mp4-muxer/mp4-muxer.mjs';

// H.264 first because every phone and social network accepts it; VP9 only as a fallback for browsers without an H.264 encoder.
const CANDIDATES = [
  { codec: 'avc1.640028', mux: 'avc', name: 'H.264' },
  { codec: 'avc1.4d0028', mux: 'avc', name: 'H.264' },
  { codec: 'avc1.42e028', mux: 'avc', name: 'H.264' },
  { codec: 'avc1.640033', mux: 'avc', name: 'H.264' },
  { codec: 'vp09.00.40.08', mux: 'vp9', name: 'VP9' },
];

export function encodingSupported() { return typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined'; }

export async function pickCodec(width, height, fps, bitrate) {
  if (!encodingSupported()) return null;
  for (const c of CANDIDATES) {
    const config = { codec: c.codec, width, height, framerate: fps, bitrate, ...(c.mux === 'avc' ? { avc: { format: 'avc' } } : {}) };
    try {
      const s = await VideoEncoder.isConfigSupported(config);
      if (s.supported) return { ...c, config };
    } catch (e) { /* try the next one */ }
  }
  return null;
}

// drawFrame(i) must leave frame i on `canvas`. Returns { blob, codec }.
export async function encodeVideo({ canvas, frames, fps, bitrate, drawFrame, onProgress, signal }) {
  const width = canvas.width, height = canvas.height;
  const pick = await pickCodec(width, height, fps, bitrate);
  if (!pick) throw new Error('This browser cannot encode video here. Try a current Chrome, Edge or Safari on a computer.');
  const muxer = new Muxer({ target: new ArrayBufferTarget(), video: { codec: pick.mux, width, height, frameRate: fps }, fastStart: 'in-memory' });
  let failure = null;
  const enc = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: e => { failure = e; } });
  enc.configure(pick.config);
  try {
    for (let i = 0; i < frames; i++) {
      if (failure) throw failure;
      if (signal && signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      await drawFrame(i);
      const frame = new VideoFrame(canvas, { timestamp: Math.round(i * 1e6 / fps), duration: Math.round(1e6 / fps) });
      enc.encode(frame, { keyFrame: i % (fps * 2) === 0 });
      frame.close();
      while (enc.encodeQueueSize > 6) await new Promise(r => setTimeout(r, 4));
      if (onProgress) onProgress(i + 1, frames);
    }
    await enc.flush();
    if (failure) throw failure;
  } finally {
    if (enc.state !== 'closed') enc.close();
  }
  muxer.finalize();
  return { blob: new Blob([muxer.target.buffer], { type: 'video/mp4' }), codec: pick.name };
}
