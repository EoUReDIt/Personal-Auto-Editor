import { useEffect, useState } from 'react';
import {
  X,
  LockOpen,
  AlertTriangle,
  CheckCircle2,
  Trash2,
  Eye,
  EyeOff,
  Download,
  RefreshCw,
} from 'lucide-react';
import { validateCustomEndpointUrl } from '../engine/dryRunPipeline';
import {
  clearServerRunLog,
  downloadRunLogFile,
  fetchRunLog,
  type RunLogSnapshot,
} from '../utils/runLogClient';
import type { AiProviderMode, CutBenchSettings, SystemCapabilities } from '../types/cutbench';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  settings: CutBenchSettings;
  onUpdateSettings: (next: CutBenchSettings) => void;
  customApiKey: string;
  onChangeCustomApiKey: (nextKey: string) => void;
  capabilities: SystemCapabilities | null;
  onClearHistory: () => void;
}

const CUSTOM_ENDPOINT_PRESETS = [
  {
    label: 'Ollama Local (Vulkan)',
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:3b',
  },
  {
    label: 'LM Studio Local',
    baseUrl: 'http://localhost:1234/v1',
    model: 'local-model',
  },
  {
    label: 'Groq OpenAI-Compat',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
  },
  {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.5-flash',
  },
];

function maskKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return 'Not set';
  if (trimmed.length <= 6) return '••••••';
  return `${trimmed.slice(0, 3)}••••${trimmed.slice(-4)}`;
}

export function SettingsModal({
  isOpen,
  onClose,
  settings,
  onUpdateSettings,
  customApiKey,
  onChangeCustomApiKey,
  capabilities,
  onClearHistory,
}: SettingsModalProps) {
  const [showKey, setShowKey] = useState(false);
  const [runLog, setRunLog] = useState<RunLogSnapshot | null>(null);
  const [logNotice, setLogNotice] = useState<string | null>(null);
  const [testingConnection, setTestingConnection] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<{ ok: boolean; message: string } | null>(
    null
  );

  async function handleTestAiConnection() {
    setTestingConnection(true);
    setConnectionStatus(null);
    try {
      const res = await fetch('/api/ai/test-connection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerMode: settings.providerMode,
          testMode: settings.isTestMode,
          customEndpoint:
            settings.providerMode === 'custom_provider'
              ? {
                  baseUrl: settings.customBaseUrl,
                  model: settings.customModel,
                  apiKey: customApiKey,
                }
              : undefined,
        }),
      });
      const data = (await res.json()) as { ok?: boolean; message?: string };
      setConnectionStatus({
        ok: Boolean(res.ok && data.ok),
        message: data.message ?? (res.ok ? 'Connection verified.' : `HTTP ${res.status}`),
      });
    } catch (err) {
      setConnectionStatus({
        ok: false,
        message: err instanceof Error ? err.message : 'Unable to reach local server.',
      });
    } finally {
      setTestingConnection(false);
    }
  }

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    fetchRunLog().then((doc) => {
      if (active) setRunLog(doc);
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      active = false;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const urlValidation = validateCustomEndpointUrl(settings.customBaseUrl);
  const providerOptions: Array<{ id: AiProviderMode; label: string; desc: string }> = [
    {
      id: 'dry_run',
      label: 'Dry Run Simulator',
      desc: '0 tokens · Deterministic pipeline logic & template titles.',
    },
    {
      id: 'offline_fallback',
      label: 'Offline Heuristic Fallback',
      desc: '0 tokens · Uses preset YAML weights and title_templates.',
    },
    {
      id: 'custom_provider',
      label: 'Custom Mode (Base URL + API Key)',
      desc: 'Full Mode (50 GB) · Any OpenAI-compatible local or cloud endpoint.',
    },
    {
      id: 'server_gemini',
      label: 'Server Gemini API',
      desc: 'Uses server-side GEMINI_API_KEY secret via /api/analyze-candidates.',
    },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Personal Auto Editor Pipeline Settings"
    >
      <div
        className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-lg border border-slate-700 bg-[#111827] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              Pipeline &amp; AI Provider Settings
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Configure 1 GB Test Mode vs. 50 GB local Full Mode, Dry Run lock, and Custom Base URL / API Key.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="divide-y divide-slate-800 px-6">
          {/* 1. Test Mode (1 GB) vs Full Mode (50 GB Local) */}
          <div className="py-5 flex items-start justify-between gap-4">
            <div className="space-y-1">
              <div className="text-sm font-medium text-slate-100">
                Test Mode (1 GB Cap)
              </div>
              <p className="text-xs text-slate-400 max-w-md">
                When enabled, caps video selection at 1 GB and limits analysis to 5 candidates. Disable to unlock 50 GB local Full Mode, 25 candidates, Custom Mode, and batch video export.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.isTestMode}
              onClick={() =>
                onUpdateSettings({
                  ...settings,
                  isTestMode: !settings.isTestMode,
                })
              }
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                settings.isTestMode ? 'bg-amber-500' : 'bg-blue-600'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  settings.isTestMode ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          {/* 2. Dry Run Only Lock */}
          <div className="py-5 flex items-start justify-between gap-4">
            <div className="space-y-1">
              <div className="text-sm font-medium text-slate-100">
                Dry Run Only (Zero Files &amp; Zero Token Usage)
              </div>
              <p className="text-xs text-slate-400 max-w-md">
                Enforces zero outbound AI requests and zero token usage while verifying the exact 1 GB and 50 GB streaming logic. Turn off only when ready to invoke your configured AI provider.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.dryRunOnly}
              onClick={() =>
                onUpdateSettings({
                  ...settings,
                  dryRunOnly: !settings.dryRunOnly,
                })
              }
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                settings.dryRunOnly ? 'bg-emerald-500' : 'bg-slate-600'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  settings.dryRunOnly ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          {/* 3. AI Provider Selection */}
          <div className="py-5 space-y-4">
            <div className="text-sm font-medium text-slate-100">AI Provider Mode</div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {providerOptions.map((opt) => {
                const isActive = settings.providerMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() =>
                      onUpdateSettings({
                        ...settings,
                        providerMode: opt.id,
                      })
                    }
                    className={`rounded-md border p-3.5 text-left transition-colors cursor-pointer ${
                      isActive
                        ? 'border-blue-500 bg-blue-500/12'
                        : 'border-slate-800 bg-[#0E1420] hover:border-slate-700'
                    }`}
                  >
                    <div className="text-sm font-medium text-slate-100">{opt.label}</div>
                    <div className="mt-1 text-xs text-slate-400">{opt.desc}</div>
                  </button>
                );
              })}
            </div>

            {/* Custom Mode Configuration (Base URL + Model + Session API Key) */}
            {settings.providerMode === 'custom_provider' && (
              <div className="rounded-md border border-slate-800 bg-[#0E1420] p-4 space-y-4">
                {settings.isTestMode ? (
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex items-start gap-2 text-xs text-amber-200">
                      <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
                      <span>
                        Custom Base URL &amp; API Key mode is gated while 1 GB Test Mode is enabled. Disable Test Mode to unlock 50 GB local Full Mode and configure your custom endpoint.
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateSettings({
                          ...settings,
                          isTestMode: false,
                        })
                      }
                      className="inline-flex items-center gap-1.5 rounded-md bg-amber-400 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-300 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <LockOpen className="h-3.5 w-3.5" />
                      <span>Unlock Full Mode</span>
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-medium text-slate-300">
                        Quick Endpoint Presets
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {CUSTOM_ENDPOINT_PRESETS.map((preset) => (
                          <button
                            key={preset.label}
                            type="button"
                            onClick={() =>
                              onUpdateSettings({
                                ...settings,
                                customBaseUrl: preset.baseUrl,
                                customModel: preset.model,
                              })
                            }
                            className="rounded border border-slate-700 bg-slate-800/80 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <label
                          htmlFor="custom-base-url"
                          className="block text-xs font-medium text-slate-300"
                        >
                          Base URL (OpenAI-Compatible)
                        </label>
                        <input
                          id="custom-base-url"
                          type="url"
                          placeholder="http://localhost:11434/v1"
                          value={settings.customBaseUrl}
                          onChange={(e) =>
                            onUpdateSettings({
                              ...settings,
                              customBaseUrl: e.target.value,
                            })
                          }
                          className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="custom-model-id"
                          className="block text-xs font-medium text-slate-300"
                        >
                          Model ID
                        </label>
                        <input
                          id="custom-model-id"
                          type="text"
                          placeholder="qwen2.5:3b or llama-3.3-70b-versatile"
                          value={settings.customModel}
                          onChange={(e) =>
                            onUpdateSettings({
                              ...settings,
                              customModel: e.target.value,
                            })
                          }
                          className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                        />
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <label
                          htmlFor="custom-api-key"
                          className="block text-xs font-medium text-slate-300"
                        >
                          Custom Provider API Key (Optional for localhost Ollama)
                        </label>
                        <span className="font-mono text-xs text-slate-500">
                          Session only · {maskKey(customApiKey)}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="relative flex-1">
                          <input
                            id="custom-api-key"
                            type={showKey ? 'text' : 'password'}
                            autoComplete="off"
                            placeholder="Paste provider key (kept in memory only, never saved to IndexedDB)"
                            value={customApiKey}
                            onChange={(e) => onChangeCustomApiKey(e.target.value)}
                            className="w-full rounded-md border border-slate-700 bg-[#0B0F17] pl-3 pr-9 py-2 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => setShowKey((prev) => !prev)}
                            aria-label={showKey ? 'Hide API key' : 'Show API key'}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 cursor-pointer"
                          >
                            {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                          </button>
                        </div>
                        {customApiKey && (
                          <button
                            type="button"
                            onClick={() => onChangeCustomApiKey('')}
                            className="rounded-md border border-slate-700 bg-slate-800 px-3 py-2 text-xs text-slate-300 hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                          >
                            Clear
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2">
                        {urlValidation.valid ? (
                          <>
                            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                            <span className="text-emerald-300">{urlValidation.reason}</span>
                          </>
                        ) : (
                          <>
                            <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                            <span className="text-amber-300">{urlValidation.reason}</span>
                          </>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={testingConnection || !urlValidation.valid}
                        onClick={handleTestAiConnection}
                        className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                      >
                        {testingConnection ? 'Testing...' : 'Test Connection (0 Tokens)'}
                      </button>
                    </div>
                    {connectionStatus && (
                      <div
                        className={`rounded border px-3 py-2 text-xs ${
                          connectionStatus.ok
                            ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                            : 'border-red-500/35 bg-red-500/10 text-red-200'
                        }`}
                      >
                        {connectionStatus.message}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {/* Server Gemini Info (Zero UI key input) */}
            {settings.providerMode === 'server_gemini' && (
              <div className="rounded-md border border-slate-800 bg-[#0E1420] p-4 text-xs text-slate-300 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium text-slate-100">
                    Server-Side Gemini Route (/api/analyze-candidates)
                  </div>
                  <button
                    type="button"
                    disabled={testingConnection}
                    onClick={handleTestAiConnection}
                    className="rounded border border-slate-700 bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                  >
                    {testingConnection ? 'Checking...' : 'Check Server AI (0 Tokens)'}
                  </button>
                </div>
                <p className="text-slate-400">
                  Reads <span className="font-mono text-slate-200">GEMINI_API_KEY</span> directly from server environment secrets ({capabilities?.hasServerGeminiKey ? 'configured on server' : 'not set in server environment'}). While Dry Run Only is enabled, 0 tokens are used.
                </p>
                {connectionStatus && (
                  <div
                    className={`rounded border px-3 py-2 text-xs ${
                      connectionStatus.ok
                        ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                        : 'border-red-500/35 bg-red-500/10 text-red-200'
                    }`}
                  >
                    {connectionStatus.message}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 4. Local JSON Run Log (run-log.json) */}
          <div className="py-5 space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1 min-w-0">
                <div className="text-sm font-medium text-slate-100">
                  JSON Run Log (run-log.json)
                </div>
                <p className="text-xs text-slate-400 max-w-md">
                  Automatically created and updated in the folder the app runs from for debugging dry runs, live provider calls, and error traces (API keys are always redacted).
                </p>
                {runLog && (
                  <div className="pt-1 text-xs font-mono text-slate-400 tabular-nums break-all">
                    {runLog.log_file} · {runLog.summary.total_events} events · {runLog.summary.error_count} errors
                  </div>
                )}
                {logNotice && (
                  <div className="text-xs text-emerald-400">{logNotice}</div>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={async () => {
                    const ok = await downloadRunLogFile();
                    setLogNotice(ok ? 'Downloaded run-log.json' : 'Log server unavailable');
                    setTimeout(() => setLogNotice(null), 2000);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800/80 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>Download JSON</span>
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const fresh = await clearServerRunLog();
                    setRunLog(fresh);
                    setLogNotice('Reset run-log.json');
                    setTimeout(() => setLogNotice(null), 2000);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800/80 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>Reset Log</span>
                </button>
              </div>
            </div>
          </div>

          {/* 5. Local IndexedDB Maintenance */}
          <div className="py-5 flex items-center justify-between gap-4">
            <div>
              <div className="text-sm font-medium text-slate-100">Local IndexedDB History</div>
              <p className="text-xs text-slate-400 mt-0.5">
                Clear all saved dry-run jobs and transcripts stored in this browser.
              </p>
            </div>
            <button
              type="button"
              onClick={onClearHistory}
              className="inline-flex items-center gap-1.5 rounded-md border border-red-500/30 bg-red-500/10 px-3.5 py-2 text-xs font-medium text-red-300 hover:bg-red-500/20 cursor-pointer whitespace-nowrap"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>Clear Jobs</span>
            </button>
          </div>
        </div>

        <div className="flex justify-end border-t border-slate-800 px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-500 cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
