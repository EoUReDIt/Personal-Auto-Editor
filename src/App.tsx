import { useEffect, useMemo, useState } from 'react';
import {
  FlaskConical,
  Film,
  SlidersHorizontal,
  GitBranch,
  Settings,
  Menu,
  X,
  Trash2,
} from 'lucide-react';
import { ArchitectureMatrix } from './components/ArchitectureMatrix';
import { DryRunLab } from './components/DryRunLab';
import { JobWorkspace } from './components/JobWorkspace';
import { PresetEditor } from './components/PresetEditor';
import { SettingsModal } from './components/SettingsModal';
import {
  FULL_MODE_CAP_GB,
  TEST_MODE_CAP_GB,
  formatBytes,
  getFeatureLimits,
  isHostedCloudPreview,
} from './config/featureLimits';
import { DEFAULT_PRESETS, VIRTUAL_TEST_PROFILES } from './config/presets';
import {
  DEFAULT_EDITOR_PERSONA_ID,
  getDefaultPersonaById,
  loadSavedEditorPersonas,
  saveEditorPersonas,
} from './config/editorPersonas';
import { runDryRunPipeline } from './engine/dryRunPipeline';
import { browserMediaProcessor } from './engine/mediaProcessor';
import { scanRealLocalVideoHighlights } from './engine/realHighlightScanner';
import { runClusterDirector } from './engine/clusterDirector';
import {
  clearStoredJobs,
  deleteStoredJob,
  listStoredJobs,
  loadStoredPresets,
  saveStoredJob,
  saveStoredPreset,
} from './storage/indexedDb';
import { recordClientRunLog } from './utils/runLogClient';
import type {
  CutBenchSettings,
  DryRunJobRecord,
  EditorPersona,
  PresetConfig,
  SystemCapabilities,
  VirtualFileProfile,
} from './types/cutbench';

type ActiveTab = 'lab' | 'workspace' | 'presets' | 'architecture';

const SETTINGS_STORAGE_KEY = 'cutbench_settings_v2';

const DEFAULT_SETTINGS: CutBenchSettings = {
  isTestMode: true,
  dryRunOnly: true,
  providerMode: 'dry_run',
  customBaseUrl: 'http://localhost:11434/v1',
  customModel: 'qwen2.5:3b',
  selectedPresetName: 'default',
  selectedPersonaId: DEFAULT_EDITOR_PERSONA_ID,
};

function loadInitialSettings(): CutBenchSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<CutBenchSettings>;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('workspace');
  const [settings, setSettings] = useState<CutBenchSettings>(loadInitialSettings);
  // Session-only custom provider API key — never persisted to localStorage or IndexedDB
  const [customApiKey, setCustomApiKey] = useState<string>('');
  const [presets, setPresets] = useState<PresetConfig[]>(DEFAULT_PRESETS);
  const [editorPersonas, setEditorPersonas] = useState<EditorPersona[]>(loadSavedEditorPersonas);
  const [jobs, setJobs] = useState<DryRunJobRecord[]>([]);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [matrixResults, setMatrixResults] = useState<DryRunJobRecord[]>([]);
  const [capabilities, setCapabilities] = useState<SystemCapabilities | null>(null);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [mobileNavOpen, setMobileNavOpen] = useState<boolean>(false);
  const [localMediaByJobId, setLocalMediaByJobId] = useState<
    Record<string, { file: File; objectUrl: string }>
  >({});
  const [cloudBannerDismissed, setCloudBannerDismissed] = useState<boolean>(false);
  const inHostedPreview = useMemo(() => isHostedCloudPreview(), []);

  const limits = useMemo(() => getFeatureLimits(settings.isTestMode), [settings.isTestMode]);

  const activePreset = useMemo(
    () => presets.find((p) => p.name === settings.selectedPresetName) ?? presets[0] ?? DEFAULT_PRESETS[0],
    [presets, settings.selectedPresetName]
  );

  const activePersona = useMemo(
    () =>
      editorPersonas.find((p) => p.id === settings.selectedPersonaId) ??
      editorPersonas[0],
    [editorPersonas, settings.selectedPersonaId]
  );

  const activeJob = useMemo(
    () => jobs.find((j) => j.id === activeJobId) ?? jobs[0] ?? null,
    [jobs, activeJobId]
  );

  useEffect(() => {
    try {
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
    } catch {
      // Ignore storage quota errors
    }
  }, [settings]);

  useEffect(() => {
    let cancelled = false;

    async function bootstrap() {
      const [storedPresets, storedJobs] = await Promise.all([
        loadStoredPresets(),
        listStoredJobs(),
      ]);

      if (cancelled) return;
      setPresets(storedPresets);

      if (storedJobs.length > 0) {
        setJobs(storedJobs);
        setActiveJobId(storedJobs[0].id);
      } else {
        // Seed initial zero-token dry run against the 10 GB cap logic so the lab is immediately actionable
        const initialPreset = storedPresets[0] ?? DEFAULT_PRESETS[0];
        const initialProfile = settings.isTestMode
          ? VIRTUAL_TEST_PROFILES[1] // 1.00 GB exact test cap
          : VIRTUAL_TEST_PROFILES[4]; // 10.00 GB full cap
        const seedJobRaw = runDryRunPipeline({
          profile: initialProfile,
          preset: initialPreset,
          isTestMode: settings.isTestMode,
          providerMode: settings.providerMode,
          customBaseUrl: settings.customBaseUrl,
          customModel: settings.customModel,
          hasCustomApiKey: Boolean(customApiKey.trim()),
        });
        const seedJob = applyAutoClusterDirector(seedJobRaw, initialPreset);
        await saveStoredJob(seedJob);
        if (!cancelled) {
          setJobs([seedJob]);
          setActiveJobId(seedJob.id);
        }
      }

      try {
        const res = await fetch('/api/system/capabilities');
        if (res.ok) {
          const caps = (await res.json()) as SystemCapabilities;
          if (!cancelled) {
            setCapabilities(caps);
            if (caps.lockFullMode && settings.isTestMode) {
              setSettings((prev) => ({ ...prev, isTestMode: false }));
            }
          }
        }
      } catch {
        // Offline / preview fallback
      }
    }

    bootstrap();
    return () => {
      cancelled = true;
    };
  }, []);

  function applyAutoClusterDirector(
    record: DryRunJobRecord,
    preset: PresetConfig
  ): DryRunJobRecord {
    if (record.status !== 'completed' || record.candidates.length === 0) return record;
    const afkWins = record.session_state?.afkWindows ?? [];
    const afkTotalSec = afkWins.reduce((sum, w) => sum + w.duration_sec, 0);
    const directed = runClusterDirector({
      candidates: record.candidates,
      sourceName: record.source_name,
      sourceDurationSec: record.source_duration_sec,
      preset,
      targetDurationSec: record.session_state?.targetDurationSec,
      selectionMode: 'auto_cluster',
      afkWindowsCount: afkWins.length,
      afkSecondsFiltered: afkTotalSec,
    });
    return {
      ...record,
      candidates: directed.candidates,
      session_state: {
        ...(record.session_state ?? {}),
        activeSeedId: directed.plan.winningSeedId,
        targetDurationSec: directed.plan.targetDurationSec,
        directorPlan: directed.plan,
        manualOverrideActive: false,
        updatedAt: new Date().toISOString(),
      },
    };
  }

  async function executeSingleDryRun(
    profile: VirtualFileProfile,
    overrideTestMode?: boolean
  ) {
    const effectiveTestMode =
      typeof overrideTestMode === 'boolean' ? overrideTestMode : settings.isTestMode;
    const rawRecord = runDryRunPipeline({
      profile,
      preset: activePreset,
      isTestMode: effectiveTestMode,
      providerMode: settings.providerMode,
      customBaseUrl: settings.customBaseUrl,
      customModel: settings.customModel,
      hasCustomApiKey: Boolean(customApiKey.trim()),
    });
    const record = applyAutoClusterDirector(rawRecord, activePreset);
    await saveStoredJob(record);
    setJobs((prev) => [record, ...prev.slice(0, 29)]);
    setActiveJobId(record.id);

    void recordClientRunLog({
      category: 'dry_run',
      level: record.status === 'completed' ? 'info' : 'warn',
      mode: effectiveTestMode ? 'test_mode_1gb' : 'full_mode_50gb',
      dry_run: settings.dryRunOnly,
      provider_mode: settings.providerMode,
      runOutcome: record.status === 'completed' ? 'completed' : 'blocked',
      tokensIn: record.tokens_in,
      tokensOut: record.tokens_out,
      summary: `Dry run (${record.status}) for ${record.source_name} (${formatBytes(record.source_size_bytes)}).`,
      details: {
        job_id: record.id,
        source_size_bytes: record.source_size_bytes,
        peak_heap_mb: record.peak_heap_mb,
        naive_heap_mb: record.naive_heap_mb,
        stream_slice_count: record.stream_slice_count,
        crosses_uint32_boundary: record.crosses_uint32_boundary,
        candidates_selected: record.candidates.filter((c) => c.status === 'selected').length,
        candidates_total: record.candidates.length,
        invariants_passed: record.invariants.filter((i) => i.passed).length,
        invariants_total: record.invariants.length,
        fallback_reason: record.narrative_fallback_reason,
      },
    });
  }

  async function executeAllSixMatrix(overrideTestMode?: boolean) {
    const effectiveTestMode =
      typeof overrideTestMode === 'boolean' ? overrideTestMode : settings.isTestMode;
    const results = VIRTUAL_TEST_PROFILES.map((profile) =>
      runDryRunPipeline({
        profile,
        preset: activePreset,
        isTestMode: effectiveTestMode,
        providerMode: settings.providerMode,
        customBaseUrl: settings.customBaseUrl,
        customModel: settings.customModel,
        hasCustomApiKey: Boolean(customApiKey.trim()),
      })
    );
    setMatrixResults(results);

    // Save the highest valid completed run from the batch to IndexedDB
    const bestCompleted =
      [...results].reverse().find((r) => r.status === 'completed') ?? results[0];
    if (bestCompleted) {
      await saveStoredJob(bestCompleted);
      setJobs((prev) => [bestCompleted, ...prev.slice(0, 29)]);
      setActiveJobId(bestCompleted.id);
    }

    void recordClientRunLog({
      category: 'matrix_run',
      level: 'info',
      mode: effectiveTestMode ? 'test_mode_1gb' : 'full_mode_50gb',
      dry_run: settings.dryRunOnly,
      provider_mode: settings.providerMode,
      runOutcome: 'completed',
      tokensIn: 0,
      tokensOut: 0,
      summary: `Executed 6-case boundary matrix (${results.filter((r) => r.status === 'completed').length}/6 passed under ${effectiveTestMode ? '1 GB Test Mode' : '50 GB Full Mode'}).`,
      details: {
        cases: results.map((r) => ({
          source: r.source_name,
          size_bytes: r.source_size_bytes,
          status: r.status,
          peak_heap_mb: r.peak_heap_mb,
          slices: r.stream_slice_count,
          selected_candidates: r.candidates.filter((c) => c.status === 'selected').length,
        })),
      },
    });
  }

  async function handleDisableTestModeAndRun(profile: VirtualFileProfile) {
    setSettings((prev) => ({ ...prev, isTestMode: false }));
    await executeSingleDryRun(profile, false);
    if (matrixResults.length > 0) {
      await executeAllSixMatrix(false);
    }
  }

  async function handleRunRealFileDryRun(
    file: File,
    overrideTestMode?: boolean
  ): Promise<{ objectUrl: string | null; codecWarning?: string; realAudioCandidates?: number }> {
    const effectiveTestMode =
      typeof overrideTestMode === 'boolean' ? overrideTestMode : settings.isTestMode;
    const probed = await browserMediaProcessor.probeLocalFileMetadata(file, effectiveTestMode);
    let record = runDryRunPipeline({
      profile: probed.descriptor,
      preset: activePreset,
      isTestMode: effectiveTestMode,
      providerMode: settings.providerMode,
      customBaseUrl: settings.customBaseUrl,
      customModel: settings.customModel,
      hasCustomApiKey: Boolean(customApiKey.trim()),
    });

    let realAudioCandidates: number | undefined;
    if (record.status === 'completed') {
      const realScan = await scanRealLocalVideoHighlights({
        sourceFile: file,
        jobId: record.id,
        sourceDurationSec: probed.descriptor.durationSec,
        preset: activePreset,
        isTestMode: effectiveTestMode,
      });
      if (realScan.usedRealAudio && realScan.candidates.length > 0) {
        realAudioCandidates = realScan.candidates.length;
        record = {
          ...record,
          loudness_profile: realScan.loudnessProfile,
          candidates: realScan.candidates,
          clip_content: realScan.clipContent,
          transcript_segments: realScan.transcriptSegments,
          session_state: {
            ...(record.session_state ?? {}),
            audioExcitementPeaks: realScan.excitementPeaks,
            afkWindows: realScan.afkWindows ?? [],
            repetitionGroups: realScan.repetitionGroups ?? [],
            updatedAt: new Date().toISOString(),
          },
        };
      }
      record = applyAutoClusterDirector(record, activePreset);
    }

    await saveStoredJob(record);
    if (probed.objectUrl) {
      setLocalMediaByJobId((prev) => ({
        ...prev,
        [record.id]: { file, objectUrl: probed.objectUrl! },
      }));
    }
    setJobs((prev) => [record, ...prev.slice(0, 29)]);
    setActiveJobId(record.id);
    setActiveTab('workspace');

    void recordClientRunLog({
      category: 'local_file_probe',
      level: probed.codecWarning ? 'warn' : 'info',
      mode: effectiveTestMode ? 'test_mode_1gb' : 'full_mode_50gb',
      dry_run: settings.dryRunOnly,
      provider_mode: settings.providerMode,
      runOutcome: 'completed',
      summary: `Probed real local video file ${file.name} (${formatBytes(file.size)}) with ${probed.firstSliceBytesRead} B header slice${realAudioCandidates ? ` and scanned ${realAudioCandidates} real audio highlight candidates` : ''}.${probed.codecWarning ? ' (codec warning)' : ''}`,
      details: {
        job_id: record.id,
        file_name: file.name,
        file_size_bytes: file.size,
        duration_sec: probed.descriptor.durationSec,
        resolution: `${probed.descriptor.width}x${probed.descriptor.height}`,
        header_slice_bytes_read: probed.firstSliceBytesRead,
        real_audio_candidates: realAudioCandidates ?? 0,
        peak_heap_mb: record.peak_heap_mb,
        codec_warning: probed.codecWarning ?? null,
      },
    });

    return {
      objectUrl: probed.objectUrl,
      codecWarning: probed.codecWarning,
      realAudioCandidates,
    };
  }

  async function handleReanalyzeActiveJob(presetNameOverride?: string) {
    if (!activeJob) return;
    const targetPreset = presetNameOverride
      ? presets.find((p) => p.name === presetNameOverride) ?? activePreset
      : activePreset;

    if (presetNameOverride && presetNameOverride !== settings.selectedPresetName) {
      setSettings((prev) => ({ ...prev, selectedPresetName: targetPreset.name }));
    }

    const attached = localMediaByJobId[activeJob.id];
    const [wStr, hStr] = activeJob.source_resolution.split(' @ ')[0]?.split('x') ?? ['1920', '1080'];
    const fpsStr = activeJob.source_resolution.split('@ ')[1]?.replace('fps', '') ?? '60';

    const rerun = runDryRunPipeline({
      profile: {
        name: activeJob.source_name,
        sizeBytes: activeJob.source_size_bytes,
        durationSec: activeJob.source_duration_sec,
        width: Number(wStr) || 1920,
        height: Number(hStr) || 1080,
        fps: Number(fpsStr) || 60,
        codec: activeJob.source_codec,
        hasWebcamOverlay: true,
        isVirtual: activeJob.is_virtual_dry_run,
        fileHandle: attached?.file,
      },
      preset: targetPreset,
      isTestMode: settings.isTestMode,
      providerMode: settings.providerMode,
      customBaseUrl: settings.customBaseUrl,
      customModel: settings.customModel,
      hasCustomApiKey: Boolean(customApiKey.trim()),
    });

    let updatedRecord: DryRunJobRecord = {
      ...rerun,
      id: activeJob.id,
      created_at: activeJob.created_at,
      session_state: activeJob.session_state,
    };

    if (attached?.file && updatedRecord.status === 'completed') {
      const realScan = await scanRealLocalVideoHighlights({
        sourceFile: attached.file,
        jobId: activeJob.id,
        sourceDurationSec: activeJob.source_duration_sec,
        preset: targetPreset,
        isTestMode: settings.isTestMode,
      });
      if (realScan.usedRealAudio && realScan.candidates.length > 0) {
        updatedRecord = {
          ...updatedRecord,
          loudness_profile: realScan.loudnessProfile,
          candidates: realScan.candidates,
          clip_content: realScan.clipContent,
          transcript_segments: realScan.transcriptSegments,
          session_state: {
            ...(updatedRecord.session_state ?? {}),
            audioExcitementPeaks: realScan.excitementPeaks,
            afkWindows: realScan.afkWindows ?? [],
            repetitionGroups: realScan.repetitionGroups ?? [],
            updatedAt: new Date().toISOString(),
          },
        };
      }
    }

    updatedRecord = applyAutoClusterDirector(updatedRecord, targetPreset);

    await saveStoredJob(updatedRecord);
    setJobs((prev) => prev.map((j) => (j.id === updatedRecord.id ? updatedRecord : j)));

    void recordClientRunLog({
      category: 'reanalyze_preset',
      level: 'info',
      mode: settings.isTestMode ? 'test_mode_1gb' : 'full_mode_50gb',
      dry_run: settings.dryRunOnly,
      provider_mode: settings.providerMode,
      runOutcome: updatedRecord.status === 'completed' ? 'completed' : 'blocked',
      summary: `Re-scored ${updatedRecord.source_name} with preset "${targetPreset.display_name}".`,
      details: {
        job_id: updatedRecord.id,
        preset_name: targetPreset.name,
        selected_candidates: updatedRecord.candidates.filter((c) => c.status === 'selected').length,
      },
    });
  }

  async function handleUpdateJob(updated: DryRunJobRecord) {
    await saveStoredJob(updated);
    setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
  }

  async function handleDeleteJob(jobId: string) {
    await deleteStoredJob(jobId);
    setLocalMediaByJobId((prev) => {
      const existing = prev[jobId];
      if (existing) {
        URL.revokeObjectURL(existing.objectUrl);
      }
      const next = { ...prev };
      delete next[jobId];
      return next;
    });
    setJobs((prev) => {
      const remaining = prev.filter((j) => j.id !== jobId);
      if (activeJobId === jobId) {
        setActiveJobId(remaining[0]?.id ?? null);
      }
      return remaining;
    });
  }

  async function handleClearAllJobs() {
    await clearStoredJobs();
    setLocalMediaByJobId((prev) => {
      Object.values(prev).forEach((entry) => URL.revokeObjectURL(entry.objectUrl));
      return {};
    });
    setJobs([]);
    setActiveJobId(null);
    setMatrixResults([]);
  }

  async function handleSavePreset(updatedPreset: PresetConfig) {
    await saveStoredPreset(updatedPreset);
    setPresets((prev) =>
      prev.map((p) => (p.name === updatedPreset.name ? updatedPreset : p))
    );
  }

  function handleSelectPersona(personaId: string) {
    setSettings((prev) => ({ ...prev, selectedPersonaId: personaId }));
  }

  function handleSavePersona(updated: EditorPersona) {
    setEditorPersonas((prev) => {
      const next = prev.map((p) => (p.id === updated.id ? updated : p));
      saveEditorPersonas(next);
      return next;
    });
  }

  function handleCreatePersona(name: string, systemPrompt: string, tagline?: string) {
    const trimmedName = name.trim().slice(0, 64);
    const trimmedPrompt = systemPrompt.trim();
    if (!trimmedName || !trimmedPrompt) return;
    const created: EditorPersona = {
      id: `custom_${Date.now().toString(36)}`,
      name: trimmedName,
      tagline: tagline?.trim() || 'Custom saved AI editor personality',
      systemPrompt: trimmedPrompt,
      isBuiltIn: false,
    };
    setEditorPersonas((prev) => {
      const next = [...prev, created];
      saveEditorPersonas(next);
      return next;
    });
    setSettings((prev) => ({ ...prev, selectedPersonaId: created.id }));
  }

  function handleDeletePersona(personaId: string) {
    setEditorPersonas((prev) => {
      const target = prev.find((p) => p.id === personaId);
      if (!target || target.isBuiltIn) return prev;
      const next = prev.filter((p) => p.id !== personaId);
      saveEditorPersonas(next);
      return next;
    });
    if (settings.selectedPersonaId === personaId) {
      setSettings((prev) => ({ ...prev, selectedPersonaId: DEFAULT_EDITOR_PERSONA_ID }));
    }
  }

  function handleResetBuiltInPersona(personaId: string) {
    const def = getDefaultPersonaById(personaId);
    if (!def) return;
    setEditorPersonas((prev) => {
      const next = prev.map((p) => (p.id === personaId ? { ...def } : p));
      saveEditorPersonas(next);
      return next;
    });
  }

  const navItems: Array<{ id: ActiveTab; label: string; icon: typeof FlaskConical }> = [
    { id: 'workspace', label: 'Auto-Cut Workspace', icon: Film },
    { id: 'lab', label: 'Dry Run Lab', icon: FlaskConical },
    { id: 'presets', label: 'Presets & Weights', icon: SlidersHorizontal },
    { id: 'architecture', label: 'Limits & Architecture', icon: GitBranch },
  ];

  const activeBreadcrumb =
    navItems.find((n) => n.id === activeTab)?.label ?? 'Auto-Cut Workspace';

  const providerSummary =
    settings.providerMode === 'custom_provider'
      ? `Custom (${settings.customBaseUrl || 'Unset'})`
      : settings.providerMode === 'server_gemini'
      ? 'Server Gemini'
      : settings.providerMode === 'offline_fallback'
      ? 'Offline Fallback'
      : 'Dry Run Simulator';

  return (
    <div className="min-h-screen bg-[#0B0F17] text-slate-100 flex">
      {/* Mobile Sidebar Backdrop */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/60 lg:hidden"
          onClick={() => setMobileNavOpen(false)}
        />
      )}

      {/* Left Sidebar (256px) */}
      <aside
        className={`fixed inset-y-0 left-0 z-50 w-64 shrink-0 border-r border-slate-800 bg-[#0E1420] flex flex-col transition-transform duration-200 lg:static lg:translate-x-0 ${
          mobileNavOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="h-14 flex items-center justify-between border-b border-slate-800 px-5">
          <span className="font-display text-base font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0">
            Personal Auto Editor
          </span>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            aria-label="Close navigation"
            className="rounded p-1 text-slate-400 hover:text-slate-100 lg:hidden cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <nav className="p-3 space-y-1 border-b border-slate-800">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isCurrent = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveTab(item.id);
                  setMobileNavOpen(false);
                }}
                className={`w-full flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  isCurrent
                    ? 'bg-slate-800 text-slate-100'
                    : 'text-slate-400 hover:bg-slate-800/40 hover:text-slate-200'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        {/* Saved IndexedDB Jobs List */}
        <div className="flex-1 overflow-y-auto p-3 space-y-2">
          <div className="flex items-center justify-between px-2 pt-1">
            <span className="text-xs font-medium text-slate-400">
              Saved Runs ({jobs.length})
            </span>
          </div>
          {jobs.length === 0 ? (
            <p className="px-2 text-xs text-slate-500">
              No saved dry runs yet.
            </p>
          ) : (
            <div className="space-y-1">
              {jobs.map((job) => {
                const isSelected = activeJob?.id === job.id;
                return (
                  <div
                    key={job.id}
                    className={`group flex items-center justify-between gap-2 rounded-md px-2.5 py-2 transition-colors ${
                      isSelected ? 'bg-blue-500/12' : 'hover:bg-slate-800/40'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setActiveJobId(job.id);
                        setActiveTab('workspace');
                        setMobileNavOpen(false);
                      }}
                      className="min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <div className="text-xs font-medium text-slate-200 truncate">
                        {job.source_name}
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums truncate">
                        {formatBytes(job.source_size_bytes)} ·{' '}
                        {job.status === 'completed'
                          ? `${job.peak_heap_mb} MB`
                          : job.status === 'blocked_test_mode'
                          ? 'Blocked 1 GB'
                          : `Over ${FULL_MODE_CAP_GB} GB`}
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteJob(job.id)}
                      aria-label={`Delete ${job.source_name}`}
                      className="opacity-0 group-hover:opacity-100 rounded p-1 text-slate-500 hover:text-red-400 transition-opacity cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </aside>

      {/* Main Content Column */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar Contract: Breadcrumb on Left, Single Primary Action on Right */}
        <header className="h-14 shrink-0 border-b border-slate-800 bg-[#0B0F17] px-4 sm:px-6 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation"
              className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 lg:hidden cursor-pointer"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-slate-500 whitespace-nowrap">Personal Auto Editor</span>
              <span className="text-slate-600">/</span>
              <h1 className="font-semibold text-slate-100 truncate">{activeBreadcrumb}</h1>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="inline-flex items-center gap-2 rounded-md border border-slate-700 bg-slate-800/80 px-3.5 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Settings className="h-3.5 w-3.5" />
              <span>Settings</span>
            </button>
          </div>
        </header>

        {/* Workspace Toolbar: Interactive Mode Switcher + Clean Unboxed Metadata */}
        <div className="border-b border-slate-800/80 bg-[#0E1420]/70 px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-1 rounded-md border border-slate-800 bg-[#0B0F17] p-1">
            <button
              type="button"
              onClick={() => setSettings((prev) => ({ ...prev, isTestMode: true }))}
              className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                settings.isTestMode
                  ? 'bg-amber-500/20 text-amber-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Test Mode ({TEST_MODE_CAP_GB} GB)
            </button>
            <button
              type="button"
              onClick={() => setSettings((prev) => ({ ...prev, isTestMode: false }))}
              className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                !settings.isTestMode
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Full Mode ({FULL_MODE_CAP_GB} GB)
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400 tabular-nums">
            <span className={settings.dryRunOnly ? 'text-emerald-400 font-medium' : 'text-amber-300 font-medium'}>
              {settings.dryRunOnly ? 'Dry Run Lock (0 Files · 0 Tokens)' : 'Live Provider Enabled'}
            </span>
            <span aria-hidden="true" className="text-slate-600">·</span>
            <span>Cap {limits.maxFileSizeLabel}</span>
            <span aria-hidden="true" className="text-slate-600">·</span>
            <span>Max {limits.maxCandidatesToAnalyze} Candidates</span>
            <span aria-hidden="true" className="text-slate-600">·</span>
            <span className="truncate max-w-xs">{providerSummary}</span>
          </div>
        </div>

        {/* Hosted Cloud / Google Workspace Preview Warning for 50 GB Local Mode */}
        {inHostedPreview && !cloudBannerDismissed && (
          <div className="border-b border-amber-500/30 bg-amber-500/10 px-4 sm:px-6 py-2.5 flex items-center justify-between gap-4 text-xs text-amber-100">
            <div>
              <strong className="font-semibold text-amber-300">Hosted Workspace Preview:</strong>{' '}
              Full Mode ({FULL_MODE_CAP_GB} GB) is built for your local PC installation—please do not load a {FULL_MODE_CAP_GB} GB video file in this cloud preview. Use Dry Run mode or small clips here, and run locally via PowerShell for large VODs.
            </div>
            <button
              type="button"
              onClick={() => setCloudBannerDismissed(true)}
              aria-label="Dismiss hosted preview notice"
              className="rounded p-1 text-amber-300/80 hover:bg-amber-500/20 hover:text-amber-100 shrink-0 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Main Viewport Content */}
        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1440px] w-full mx-auto">
          {activeTab === 'lab' && (
            <DryRunLab
              settings={settings}
              hasCustomApiKey={Boolean(customApiKey.trim())}
              activePreset={activePreset}
              latestJob={activeJob}
              matrixResults={matrixResults}
              onRunSingle={(profile) => executeSingleDryRun(profile)}
              onRunMatrix={() => executeAllSixMatrix()}
              onDisableTestModeAndRun={handleDisableTestModeAndRun}
              onInspectJob={(job) => {
                setActiveJobId(job.id);
                setActiveTab('workspace');
              }}
              onOpenSettings={() => setSettingsOpen(true)}
            />
          )}

          {activeTab === 'workspace' && (
            <JobWorkspace
              job={activeJob}
              sourceFile={activeJob ? localMediaByJobId[activeJob.id]?.file ?? null : null}
              sourcePreviewUrl={activeJob ? localMediaByJobId[activeJob.id]?.objectUrl ?? null : null}
              settings={settings}
              presets={presets}
              activePreset={activePreset}
              editorPersonas={editorPersonas}
              activePersona={activePersona}
              customApiKey={customApiKey}
              onSelectPersona={handleSelectPersona}
              onSavePersona={handleSavePersona}
              onCreatePersona={handleCreatePersona}
              onDeletePersona={handleDeletePersona}
              onResetPersona={handleResetBuiltInPersona}
              onRunRealFileDryRun={handleRunRealFileDryRun}
              onReanalyzeWithPreset={handleReanalyzeActiveJob}
              onDisableTestMode={() =>
                setSettings((prev) => ({ ...prev, isTestMode: false }))
              }
              onUpdateJob={handleUpdateJob}
              onSwitchToLab={() => setActiveTab('lab')}
            />
          )}

          {activeTab === 'presets' && (
            <PresetEditor
              presets={presets}
              selectedPresetName={settings.selectedPresetName}
              onSelectPreset={(name) =>
                setSettings((prev) => ({ ...prev, selectedPresetName: name }))
              }
              onSavePreset={handleSavePreset}
            />
          )}

          {activeTab === 'architecture' && <ArchitectureMatrix />}
        </main>
      </div>

      <SettingsModal
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        onUpdateSettings={setSettings}
        customApiKey={customApiKey}
        onChangeCustomApiKey={setCustomApiKey}
        capabilities={capabilities}
        onClearHistory={handleClearAllJobs}
      />
    </div>
  );
}
