export interface CutBenchLimits {
  isTestMode: boolean;
  modeLabel: string;
  maxFileSizeBytes: number;
  maxFileSizeGb: number;
  maxFileSizeLabel: string;
  maxCandidatesToAnalyze: number;
  allowLocalAiBridge: boolean;
  allowMultimodalKeyframes: boolean;
  allowBatchExport: boolean;
  streamSliceBytes: number;
  maxSafePeakHeapMb: number;
  maxWasmMemfsOutputBytes: number;
  maxStage2PayloadBytes: number;
}

export const BYTES_PER_MB = 1024 * 1024;
export const BYTES_PER_GB = 1024 * 1024 * 1024;
export const UINT32_MAX_BYTES = 4_294_967_295; // 4 GiB - 1

export const TEST_MODE_CAP_GB = 1;
export const FULL_MODE_CAP_GB = 50;

export const TEST_MODE_MAX_BYTES = TEST_MODE_CAP_GB * BYTES_PER_GB;
export const FULL_MODE_MAX_BYTES = FULL_MODE_CAP_GB * BYTES_PER_GB;

export const STREAM_SLICE_BYTES = 4 * BYTES_PER_MB; // 4 MiB sliding BlobSource/File.slice window
export const MAX_SAFE_PEAK_HEAP_MB = 128; // Constant browser heap target regardless of file size (even at 50 GB)
export const MAX_WASM_MEMFS_OUTPUT_BYTES = 512 * BYTES_PER_MB; // 512 MiB safe output ceiling for WASM MEMFS clip
export const MAX_STAGE2_PAYLOAD_BYTES = 15 * BYTES_PER_MB; // 15 MiB Stage 2 compact payload budget

export function isHostedCloudPreview(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname;
  // The desktop app (Wails) serves the screens from wails.localhost, which is this computer too.
  const isThisComputer =
    host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  return !isThisComputer;
}

export function getFeatureLimits(testModeEnabled: boolean): CutBenchLimits {
  if (testModeEnabled) {
    return {
      isTestMode: true,
      modeLabel: 'Test Mode',
      maxFileSizeBytes: TEST_MODE_MAX_BYTES,
      maxFileSizeGb: TEST_MODE_CAP_GB,
      maxFileSizeLabel: `${TEST_MODE_CAP_GB} GB`,
      maxCandidatesToAnalyze: 5,
      allowLocalAiBridge: false,
      allowMultimodalKeyframes: false,
      allowBatchExport: false,
      streamSliceBytes: STREAM_SLICE_BYTES,
      maxSafePeakHeapMb: MAX_SAFE_PEAK_HEAP_MB,
      maxWasmMemfsOutputBytes: MAX_WASM_MEMFS_OUTPUT_BYTES,
      maxStage2PayloadBytes: MAX_STAGE2_PAYLOAD_BYTES,
    };
  }

  return {
    isTestMode: false,
    modeLabel: 'Full Mode',
    maxFileSizeBytes: FULL_MODE_MAX_BYTES,
    maxFileSizeGb: FULL_MODE_CAP_GB,
    maxFileSizeLabel: `${FULL_MODE_CAP_GB} GB`,
    maxCandidatesToAnalyze: 25,
    allowLocalAiBridge: true,
    allowMultimodalKeyframes: true,
    allowBatchExport: true,
    streamSliceBytes: STREAM_SLICE_BYTES,
    maxSafePeakHeapMb: MAX_SAFE_PEAK_HEAP_MB,
    maxWasmMemfsOutputBytes: MAX_WASM_MEMFS_OUTPUT_BYTES,
    maxStage2PayloadBytes: MAX_STAGE2_PAYLOAD_BYTES,
  };
}

export interface FileGateResult {
  allowed: boolean;
  reason: 'ok' | 'exceeds_test_mode_unlockable' | 'exceeds_full_mode_cap' | 'empty_file';
  fileSizeGb: number;
  activeCapGb: number;
  fullCapGb: number;
  canUnlockByDisablingTestMode: boolean;
  message: string;
}

export function evaluateFileSizeGate(sizeBytes: number, isTestMode: boolean): FileGateResult {
  const limits = getFeatureLimits(isTestMode);
  const fileSizeGb = Number((sizeBytes / BYTES_PER_GB).toFixed(2));

  if (sizeBytes <= 0) {
    return {
      allowed: false,
      reason: 'empty_file',
      fileSizeGb: 0,
      activeCapGb: limits.maxFileSizeGb,
      fullCapGb: FULL_MODE_CAP_GB,
      canUnlockByDisablingTestMode: false,
      message: 'File size must be greater than 0 bytes.',
    };
  }

  if (sizeBytes <= limits.maxFileSizeBytes) {
    return {
      allowed: true,
      reason: 'ok',
      fileSizeGb,
      activeCapGb: limits.maxFileSizeGb,
      fullCapGb: FULL_MODE_CAP_GB,
      canUnlockByDisablingTestMode: false,
      message: `Within ${limits.modeLabel} streaming limit (${fileSizeGb} GB / ${limits.maxFileSizeLabel}).`,
    };
  }

  if (isTestMode && sizeBytes <= FULL_MODE_MAX_BYTES) {
    return {
      allowed: false,
      reason: 'exceeds_test_mode_unlockable',
      fileSizeGb,
      activeCapGb: TEST_MODE_CAP_GB,
      fullCapGb: FULL_MODE_CAP_GB,
      canUnlockByDisablingTestMode: true,
      message: `This file is ${fileSizeGb} GB, which exceeds the ${TEST_MODE_CAP_GB} GB Test Mode limit. Disable Test Mode to unlock ${FULL_MODE_CAP_GB} GB streaming support and full features.`,
    };
  }

  return {
    allowed: false,
    reason: 'exceeds_full_mode_cap',
    fileSizeGb,
    activeCapGb: limits.maxFileSizeGb,
    fullCapGb: FULL_MODE_CAP_GB,
    canUnlockByDisablingTestMode: false,
    message: `This file is ${fileSizeGb} GB, which exceeds the ${FULL_MODE_CAP_GB} GB Full Mode browser cap. Trim the source or use the Localhost AMD native engine.`,
  };
}

export function formatBytes(bytes: number): string {
  if (bytes >= BYTES_PER_GB) {
    return `${(bytes / BYTES_PER_GB).toFixed(2)} GB`;
  }
  if (bytes >= BYTES_PER_MB) {
    return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

export function formatTimestamp(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
