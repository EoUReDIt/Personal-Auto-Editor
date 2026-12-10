import {
  BYTES_PER_MB,
  STREAM_SLICE_BYTES,
  UINT32_MAX_BYTES,
  evaluateFileSizeGate,
  getFeatureLimits,
} from '../config/featureLimits';
import type { MediaEngineMode, VideoContainerCodec } from '../types/cutbench';
import { releaseMediaResources } from './edgeSnapping';

export interface MediaSourceDescriptor {
  name: string;
  sizeBytes: number;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  codec: VideoContainerCodec;
  hasWebcamOverlay: boolean;
  isVirtual: boolean;
  fileHandle?: File;
  codecWarning?: string;
}

export interface StreamPlan {
  engineMode: MediaEngineMode;
  sliceBytes: number;
  totalSlices: number;
  lastByteOffset: number;
  crossesUint32Boundary: boolean;
  uses64BitSafeOffsets: boolean;
  estimatedPeakHeapMb: number;
  naiveHeapMb: number;
  audioSampleRateHz: number;
  audioChannels: number;
  audioRingBufferMb: number;
  frameSampleIntervalSec: number;
  sampledFrameCount: number;
}

export interface MediaProcessor {
  readonly mode: MediaEngineMode;
  buildStreamPlan(source: MediaSourceDescriptor, isTestMode: boolean): StreamPlan;
  probeLocalFileMetadata(file: File, isTestMode: boolean): Promise<{
    descriptor: MediaSourceDescriptor;
    objectUrl: string | null;
    firstSliceBytesRead: number;
    codecWarning?: string;
  }>;
}

/**
 * BrowserStreamingMediaProcessor implements the 10 GB-safe browser architecture:
 * - Never calls file.arrayBuffer(), FileReader.readAsArrayBuffer(), or full-file decodeAudioData().
 * - Reads only fixed 4 MiB byte-range windows via File.slice() / BlobSource.
 * - Keeps video preview strictly on disk via URL.createObjectURL(file).
 * - Can be swapped for a LocalhostAmdNativeProcessor (FFmpeg d3d11va + h264_amf) after GitHub port.
 */
export class BrowserStreamingMediaProcessor implements MediaProcessor {
  readonly mode: MediaEngineMode = 'browser_streaming';

  buildStreamPlan(source: MediaSourceDescriptor, isTestMode: boolean): StreamPlan {
    const limits = getFeatureLimits(isTestMode);
    const sliceBytes = limits.streamSliceBytes;
    const totalSlices = Math.max(1, Math.ceil(source.sizeBytes / sliceBytes));
    const lastByteOffset = Math.max(0, source.sizeBytes - 1);
    const crossesUint32Boundary = source.sizeBytes > UINT32_MAX_BYTES;
    const uses64BitSafeOffsets = Number.isSafeInteger(source.sizeBytes) && lastByteOffset < Number.MAX_SAFE_INTEGER;

    // Constant-memory sliding buffers:
    // - Demux chunk window: 4 MiB active + 4 MiB lookahead (~8 MiB)
    // - Streaming PCM RMS ring buffer: 10s mono 16kHz Float32 (~0.64 MiB) + AudioDecoder pool (~18 MiB)
    // - Reusable 640x360 frame canvas + MediaPipe WebGL session (~28 MiB)
    // - IndexedDB metadata & UI state (~16 MiB)
    // - Minor overhead scaling logarithmically for seek index table on multi-hour files (max ~18 MiB at 50 GB)
    const seekIndexOverheadMb = Math.min(18, Math.round(Math.log2(Math.max(2, totalSlices)) * 1.15));
    const estimatedPeakHeapMb = Number((70 + seekIndexOverheadMb).toFixed(1));

    // What naive arrayBuffer() + decodeAudioData() + MEMFS writeFile() would allocate:
    const rawFileMb = source.sizeBytes / BYTES_PER_MB;
    const uncompressedPcmMb = (source.durationSec * 48000 * 2 * 4) / BYTES_PER_MB;
    const naiveHeapMb = Math.round(rawFileMb + uncompressedPcmMb);

    // Sample 1 frame every 2s for <= 30m clips, scaling cleanly to every 4s for multi-hour 50 GB VODs
    const frameSampleIntervalSec = source.durationSec > 5400 ? 4 : source.durationSec > 1800 ? 3 : 2;
    const sampledFrameCount = Math.max(1, Math.floor(source.durationSec / frameSampleIntervalSec));

    return {
      engineMode: this.mode,
      sliceBytes,
      totalSlices,
      lastByteOffset,
      crossesUint32Boundary,
      uses64BitSafeOffsets,
      estimatedPeakHeapMb,
      naiveHeapMb,
      audioSampleRateHz: 16000,
      audioChannels: 1,
      audioRingBufferMb: 18.6,
      frameSampleIntervalSec,
      sampledFrameCount,
    };
  }

  async probeLocalFileMetadata(
    file: File,
    isTestMode: boolean
  ): Promise<{
    descriptor: MediaSourceDescriptor;
    objectUrl: string | null;
    firstSliceBytesRead: number;
    codecWarning?: string;
  }> {
    const gate = evaluateFileSizeGate(file.size, isTestMode);
    if (!gate.allowed) {
      throw new Error(gate.message);
    }

    // Read only a tiny 64 KB header slice via File.slice() to prove zero full-file allocation
    const headerSlice = file.slice(0, Math.min(file.size, 65536));
    const headerBuf = await headerSlice.arrayBuffer();

    const objectUrl = URL.createObjectURL(file);
    const probed = await new Promise<{
      duration: number;
      width: number;
      height: number;
      codecWarning?: string;
    }>((resolve) => {
      const video = document.createElement('video');
      video.preload = 'metadata';
      video.muted = true;
      const timer = window.setTimeout(() => {
        cleanup();
        resolve({
          duration: 600,
          width: 1920,
          height: 1080,
          codecWarning: `Timed out reading video metadata for "${file.name}". Browser may not natively decode this container/codec — use MP4 (H.264) or export via the 1-click Windows FFmpeg .BAT script.`,
        });
      }, 6000);
      const cleanup = () => {
        window.clearTimeout(timer);
        releaseMediaResources(video);
      };
      video.onloadedmetadata = () => {
        const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 600;
        const width = video.videoWidth || 1920;
        const height = video.videoHeight || 1080;
        cleanup();
        resolve({ duration, width, height });
      };
      video.onerror = () => {
        cleanup();
        resolve({
          duration: 600,
          width: 1920,
          height: 1080,
          codecWarning: `Browser cannot natively decode "${file.name}" (e.g., MKV/HEVC/AV1). You can still generate cutlists and cut it locally with GPU acceleration using the 1-click Windows FFmpeg .BAT script.`,
        });
      };
      video.src = objectUrl;
    });

    const lower = file.name.toLowerCase();
    let codec: VideoContainerCodec = 'mp4_h264';
    if (lower.endsWith('.mkv')) codec = 'mkv_av1';
    else if (lower.endsWith('.webm')) codec = 'webm_vp9';
    else if (lower.includes('hevc') || lower.includes('h265')) codec = 'mp4_hevc';

    return {
      descriptor: {
        name: file.name,
        sizeBytes: file.size,
        durationSec: Math.round(probed.duration),
        width: probed.width,
        height: probed.height,
        fps: 30,
        codec,
        hasWebcamOverlay: probed.width > probed.height,
        isVirtual: false,
        fileHandle: file,
        codecWarning: probed.codecWarning,
      },
      objectUrl,
      firstSliceBytesRead: headerBuf.byteLength,
      codecWarning: probed.codecWarning,
    };
  }
}

export const browserMediaProcessor = new BrowserStreamingMediaProcessor();

export function estimateClipBytes(sourceSizeBytes: number, sourceDurationSec: number, clipDurationSec: number): number {
  if (sourceDurationSec <= 0) return 0;
  const bytesPerSec = sourceSizeBytes / sourceDurationSec;
  return Math.round(bytesPerSec * clipDurationSec * 1.05); // +5% container/keyframe mux overhead
}

export function getSliceWindowCount(sizeBytes: number): number {
  return Math.max(1, Math.ceil(sizeBytes / STREAM_SLICE_BYTES));
}
