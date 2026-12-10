import { MAX_AUDIO_DECODE_BYTES } from './edgeSnapping';

/**
 * Shared WeakMap cache of decoded AudioBuffers keyed by File object.
 * Ensures that loading a local video, scanning real highlights, snapping speech edges,
 * and exporting a Final Cut reel or batch clips decodes audio AT MOST ONCE per file.
 */
const decodedAudioCache = new WeakMap<File, AudioBuffer>();

export async function getOrDecodeFileAudio(
  sourceFile: File
): Promise<{ buffer: AudioBuffer | null; reason?: string }> {
  const cached = decodedAudioCache.get(sourceFile);
  if (cached) {
    return { buffer: cached };
  }

  if (sourceFile.size > MAX_AUDIO_DECODE_BYTES) {
    const sizeMb = Math.round(sourceFile.size / (1024 * 1024));
    return {
      buffer: null,
      reason: `File is ${sizeMb} MB (> 600 MB fast offline decode cap).`,
    };
  }

  const AudioContextCtor =
    typeof window !== 'undefined'
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      : undefined;

  if (!AudioContextCtor) {
    return { buffer: null, reason: 'WebAudio AudioContext unavailable in this browser.' };
  }

  const decodeCtx = new AudioContextCtor();
  try {
    const rawBuf = await sourceFile.arrayBuffer();
    const decoded = await decodeCtx.decodeAudioData(rawBuf);
    decodedAudioCache.set(sourceFile, decoded);
    return { buffer: decoded };
  } catch {
    return {
      buffer: null,
      reason: 'Browser decodeAudioData could not decode container audio directly.',
    };
  } finally {
    await decodeCtx.close().catch(() => undefined);
  }
}

export function mixAudioBufferToMono(decoded: AudioBuffer): Float32Array {
  const len = decoded.length;
  const mono = new Float32Array(len);
  const chCount = Math.max(1, decoded.numberOfChannels);
  for (let ch = 0; ch < chCount; ch++) {
    const data = decoded.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      mono[i] += data[i] / chCount;
    }
  }
  return mono;
}
