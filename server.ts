import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  FULL_MODE_CAP_GB,
  TEST_MODE_CAP_GB,
  evaluateFileSizeGate,
  getFeatureLimits,
} from './src/config/featureLimits.ts';
import {
  appendRunLog,
  getRunLogFilePath,
  readRunLog,
  resetRunLog,
} from './src/server/runLogger.ts';
import { parseAiJsonWithFallback } from './src/engine/aiResponseParser.ts';
import {
  DEFAULT_EDITOR_PERSONAS,
  DEFAULT_EDITOR_PERSONA_ID,
  buildDirectorSystemInstruction,
} from './src/config/editorPersonas.ts';
import {
  DEFAULT_HOST,
  buildHostGuardConfig,
  checkHostGuard,
  isLoopbackHost,
} from './src/server/hostGuard.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
// Listen only on this computer unless HOST is set (see src/server/hostGuard.ts).
const HOST = (process.env.HOST || DEFAULT_HOST).trim();
const hostGuardConfig = buildHostGuardConfig(process.env);
const isProduction = process.env.NODE_ENV === 'production';

interface CandidateInput {
  id: string;
  start_sec: number;
  end_sec: number;
  heuristic_score: number;
  loudness_db: number;
  face_presence_ratio: number;
  transcript_text?: string;
  cluster_id?: number;
  cluster_label?: string;
  signature_grade?: number;
  afk_score?: number;
  visual_motion_score?: number;
  repetition_score?: number;
  scene_group_id?: number;
  dialogue_density?: number;
  dialogue_hook_score?: number;
  spoken_excerpt?: string;
}

interface AnalyzeRequestBody {
  testMode?: boolean;
  dryRun?: boolean;
  providerMode?: 'dry_run' | 'offline_fallback' | 'custom_provider' | 'server_gemini';
  sourceSizeBytes?: number;
  presetName?: string;
  narrativePromptStyle?: string;
  titleTemplates?: string[];
  cuttingRules?: Record<string, unknown>;
  framingTemplateId?: string;
  framingGuidance?: string;
  clusterSummary?: Array<{
    clusterId: number;
    label: string;
    memberCount: number;
    avgGrade: number;
    peakLoudnessDb: number;
  }>;
  audioExcitementPeaks?: Array<{ sec: number; rmsDb: number; relativeSpikeDb: number }>;
  keyframes?: Array<{
    candidate_id: string;
    timestamp_sec: number;
    dataUrl: string;
  }>;
  gpuSummary?: {
    renderer?: string;
    webCodecsVideoEncoder?: boolean;
  };
  candidates?: CandidateInput[];
  personaId?: string;
  personaName?: string;
  customSystemPrompt?: string;
  customEndpoint?: {
    baseUrl?: string;
    model?: string;
    apiKey?: string;
  };
}

interface SanitizedKeyframe {
  candidate_id: string;
  timestamp_sec: number;
  mimeType: 'image/jpeg';
  base64Data: string;
  dataUrl: string;
}

function sanitizeIncomingKeyframes(raw: AnalyzeRequestBody['keyframes']): SanitizedKeyframe[] {
  if (!Array.isArray(raw)) return [];
  const valid: SanitizedKeyframe[] = [];
  for (const item of raw) {
    if (valid.length >= 8) break;
    if (!item || typeof item.dataUrl !== 'string' || typeof item.candidate_id !== 'string') continue;
    const prefix = 'data:image/jpeg;base64,';
    if (!item.dataUrl.startsWith(prefix)) continue;
    const base64Data = item.dataUrl.slice(prefix.length);
    // Hard safety cap (~160 KB base64 per 384px JPEG keyframe)
    if (base64Data.length < 100 || base64Data.length > 220_000) continue;
    valid.push({
      candidate_id: item.candidate_id,
      timestamp_sec: Number(item.timestamp_sec) || 0,
      mimeType: 'image/jpeg',
      base64Data,
      dataUrl: item.dataUrl,
    });
  }
  return valid;
}

function isTransientStatusError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\b(429|503|502|504|UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded|rate limit)\b/i.test(msg);
}

async function withTransientRetry<T>(fn: () => Promise<T>, maxRetries: number = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt >= maxRetries || !isTransientStatusError(err)) {
        throw err;
      }
      const backoffMs = 600 * Math.pow(2, attempt);
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }
  throw lastError;
}

function validateSafeBaseUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  const isLocal =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new Error('Custom Base URL must use https:// (or http:// for localhost/127.0.0.1).');
  }
  return parsed.toString().replace(/\/$/, '');
}

async function createServer() {
  const app = express();
  app.disable('x-powered-by');
  // Runs before every route, the page and the API alike, so nothing answers a
  // request from another device or another website unless .env allows it.
  app.use((req, res, next) => {
    const verdict = checkHostGuard(
      { host: req.headers.host, origin: req.headers.origin },
      hostGuardConfig
    );
    if (!verdict.ok) {
      res.status(403).type('text/plain').send(verdict.reason);
      return;
    }
    next();
  });
  app.use(express.json({ limit: '16mb' }));

  app.get('/api/system/capabilities', (_req, res) => {
    const lockFullMode = process.env.CUTBENCH_LOCK_FULL_MODE === 'true';
    const defaultTestMode = lockFullMode
      ? false
      : process.env.DEFAULT_TEST_MODE !== 'false';

    res.json({
      runtimeMode: 'browser_streaming',
      defaultTestMode,
      lockFullMode,
      hasServerGeminiKey: Boolean(
        process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
      ),
      testModeCapGb: TEST_MODE_CAP_GB,
      fullModeCapGb: FULL_MODE_CAP_GB,
      amdNativeDetected: false,
      runLogFile: getRunLogFilePath(),
    });
  });

  // Zero-token connection & configuration health check for Cloud AI / Custom OpenAI-compatible endpoints
  app.post('/api/ai/test-connection', async (req, res) => {
    const body = (req.body ?? {}) as {
      providerMode?: 'dry_run' | 'offline_fallback' | 'custom_provider' | 'server_gemini';
      testMode?: boolean;
      customEndpoint?: { baseUrl?: string; model?: string; apiKey?: string };
    };
    const providerMode = body.providerMode ?? 'server_gemini';

    try {
      if (providerMode === 'dry_run' || providerMode === 'offline_fallback') {
        res.json({
          ok: true,
          tokensUsed: 0,
          message: `Local ${providerMode} mode ready (0 tokens, no outbound network required).`,
        });
        return;
      }

      if (providerMode === 'server_gemini') {
        const hasKey = Boolean(
          process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
        );
        if (!hasKey) {
          res.status(503).json({
            ok: false,
            tokensUsed: 0,
            message: 'Server GEMINI_API_KEY secret is not configured in environment variables.',
          });
          return;
        }
        res.json({
          ok: true,
          tokensUsed: 0,
          message: 'Server Gemini proxy is configured and ready (model: gemini-4-hydrogen · ThinkingLevel.LOW · 0 tokens used for test).',
        });
        return;
      }

      // Custom OpenAI-compatible endpoint zero-token /models reachability ping
      const rawBaseUrl = body.customEndpoint?.baseUrl ?? '';
      const apiKey = (body.customEndpoint?.apiKey ?? '').trim();
      if (!rawBaseUrl) {
        res.status(400).json({ ok: false, tokensUsed: 0, message: 'Custom Base URL is required.' });
        return;
      }
      const safeBaseUrl = validateSafeBaseUrl(rawBaseUrl);
      const modelsUrl = safeBaseUrl.endsWith('/chat/completions')
        ? safeBaseUrl.replace(/\/chat\/completions$/, '/models')
        : `${safeBaseUrl}/models`;

      const headers: Record<string, string> = {};
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const ping = await fetch(modelsUrl, { method: 'GET', headers, signal: controller.signal });
        if (!ping.ok) {
          res.status(ping.status).json({
            ok: false,
            tokensUsed: 0,
            message: `Custom endpoint responded HTTP ${ping.status} at ${modelsUrl}. Check Base URL or API key.`,
          });
          return;
        }
        res.json({
          ok: true,
          tokensUsed: 0,
          message: `Connected to ${safeBaseUrl} (HTTP ${ping.status} · 0 tokens used).`,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to reach AI endpoint.';
      res.status(502).json({
        ok: false,
        tokensUsed: 0,
        message: `Connection check failed: ${msg}`,
      });
    }
  });

  app.get('/api/logs', async (_req, res) => {
    try {
      const doc = await readRunLog();
      res.json(doc);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to read run-log.json.';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/logs/record', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        category?: string;
        level?: 'info' | 'warn' | 'error';
        mode?: string;
        dry_run?: boolean;
        provider_mode?: string;
        summary?: string;
        runOutcome?: 'completed' | 'blocked' | 'error';
        tokensIn?: number;
        tokensOut?: number;
        details?: Record<string, unknown>;
      };

      const level =
        body.level === 'warn' || body.level === 'error' ? body.level : 'info';

      const doc = await appendRunLog({
        source: 'client',
        category: typeof body.category === 'string' && body.category.trim() ? body.category.trim() : 'client_event',
        level,
        mode: typeof body.mode === 'string' ? body.mode : undefined,
        dry_run: typeof body.dry_run === 'boolean' ? body.dry_run : undefined,
        provider_mode: typeof body.provider_mode === 'string' ? body.provider_mode : undefined,
        summary:
          typeof body.summary === 'string' && body.summary.trim()
            ? body.summary.trim()
            : 'Recorded client pipeline event.',
        runOutcome: body.runOutcome,
        tokensIn: typeof body.tokensIn === 'number' ? body.tokensIn : undefined,
        tokensOut: typeof body.tokensOut === 'number' ? body.tokensOut : undefined,
        details: body.details,
      });

      res.json({ ok: true, log_file: doc.log_file, summary: doc.summary });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to write run-log.json.';
      res.status(500).json({ error: message });
    }
  });

  app.delete('/api/logs', async (_req, res) => {
    try {
      const fresh = await resetRunLog();
      res.json(fresh);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to reset run-log.json.';
      res.status(500).json({ error: message });
    }
  });

  // Real Dialogue Analyzer Route (server-side Gemini 3.5 Transcribe on compact 16kHz WAV highlight slices)
  app.post('/api/transcribe-dialogue', async (req, res) => {
    const startedAt = Date.now();
    const body = (req.body ?? {}) as {
      providerMode?: string;
      dryRun?: boolean;
      slices?: Array<{
        candidate_id?: string;
        start_sec?: number;
        end_sec?: number;
        wavBase64?: string;
      }>;
    };

    const rawSlices = Array.isArray(body.slices) ? body.slices.slice(0, 6) : [];
    if (body.dryRun || body.providerMode === 'dry_run' || body.providerMode === 'offline_fallback') {
      res.json({
        transcribed: false,
        reason: 'dry_run_mode',
        transcripts: [],
      });
      return;
    }

    if (!process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEY === 'MY_GEMINI_API_KEY') {
      res.status(503).json({
        error: 'GEMINI_API_KEY is not configured in Settings > Secrets for dialogue transcription.',
      });
      return;
    }

    if (rawSlices.length === 0) {
      res.json({ transcribed: true, transcripts: [] });
      return;
    }

    try {
      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });

      const transcripts: Array<{
        candidate_id: string;
        start_sec: number;
        end_sec: number;
        text: string;
      }> = [];

      // Process up to 2 slices concurrently to stay fast and avoid rate bursts
      const validSlices = rawSlices.filter(
        (s): s is { candidate_id: string; start_sec: number; end_sec: number; wavBase64: string } =>
          Boolean(
            s &&
              typeof s.candidate_id === 'string' &&
              typeof s.wavBase64 === 'string' &&
              s.wavBase64.length > 200 &&
              s.wavBase64.length <= 2_600_000
          )
      );

      for (let i = 0; i < validSlices.length; i += 2) {
        const batch = validSlices.slice(i, i + 2);
        const batchRes = await Promise.all(
          batch.map(async (slice) => {
            try {
              const audioPart = {
                inlineData: {
                  mimeType: 'audio/wav',
                  data: slice.wavBase64,
                },
              };
              const response = await withTransientRetry(() =>
                ai.models.generateContent({
                  model: 'gemini-3.5-transcribe',
                  contents: {
                    parts: [
                      audioPart,
                      {
                        text: 'Transcribe ONLY genuine spoken human dialogue/voiceover in this short video clip. Return clean natural text with punctuation. If there is only gameplay SFX, music, or silence with NO spoken words, return an empty string.',
                      },
                    ],
                  },
                })
              );
              const cleaned = (response.text ?? '')
                .replace(/\[[^\]]*\]/g, '')
                .replace(/^(no speech|silence|music|none|n\/a)\.?$/i, '')
                .replace(/\s+/g, ' ')
                .trim();
              return {
                candidate_id: slice.candidate_id,
                start_sec: Number(slice.start_sec) || 0,
                end_sec: Number(slice.end_sec) || 0,
                text: cleaned,
              };
            } catch {
              return {
                candidate_id: slice.candidate_id,
                start_sec: Number(slice.start_sec) || 0,
                end_sec: Number(slice.end_sec) || 0,
                text: '',
              };
            }
          })
        );
        transcripts.push(...batchRes.filter((t) => t.text.length >= 2));
      }

      await appendRunLog({
        source: 'server',
        category: 'dialogue_transcribe',
        level: 'info',
        provider_mode: 'server_gemini',
        runOutcome: 'completed',
        summary: `Gemini 3.5 Transcribe analyzed ${validSlices.length} highlight audio slices and extracted spoken dialogue for ${transcripts.length} clips.`,
        details: {
          model: 'gemini-3.5-transcribe',
          slices_received: validSlices.length,
          transcripts_found: transcripts.length,
          duration_ms: Date.now() - startedAt,
        },
      });

      res.json({
        transcribed: true,
        model: 'gemini-3.5-transcribe',
        transcripts,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Dialogue transcription failed.';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/analyze-candidates', async (req, res) => {
    const startedAt = Date.now();
    const body = (req.body ?? {}) as AnalyzeRequestBody;
    const isTestMode = Boolean(body.testMode ?? true);
    const dryRun = Boolean(body.dryRun ?? true);
    const providerMode = body.providerMode ?? 'dry_run';
    const modeTag = isTestMode ? 'test_mode_1gb' : 'full_mode_50gb';
    const activePersonaId =
      typeof body.personaId === 'string' && body.personaId.trim()
        ? body.personaId.trim()
        : DEFAULT_EDITOR_PERSONA_ID;
    const activePersonaName =
      typeof body.personaName === 'string' && body.personaName.trim()
        ? body.personaName.trim().slice(0, 80)
        : DEFAULT_EDITOR_PERSONAS[0].name;
    const directorSystemInstruction = buildDirectorSystemInstruction({
      personaPrompt: body.customSystemPrompt,
      personaName: activePersonaName,
    });

    try {
      const limits = getFeatureLimits(isTestMode);

      if (typeof body.sourceSizeBytes === 'number' && body.sourceSizeBytes > 0) {
        const gate = evaluateFileSizeGate(body.sourceSizeBytes, isTestMode);
        if (!gate.allowed) {
          await appendRunLog({
            source: 'server',
            category: 'api_analyze',
            level: 'warn',
            mode: modeTag,
            dry_run: dryRun,
            provider_mode: providerMode,
            runOutcome: 'blocked',
            summary: `Blocked /api/analyze-candidates by ${limits.modeLabel} size gate (${gate.fileSizeGb} GB / ${gate.activeCapGb} GB).`,
            details: {
              http_status: 413,
              source_size_bytes: body.sourceSizeBytes,
              can_unlock_by_disabling_test_mode: gate.canUnlockByDisablingTestMode,
              duration_ms: Date.now() - startedAt,
            },
          });
          res.status(413).json({
            error: gate.message,
            canUnlockByDisablingTestMode: gate.canUnlockByDisablingTestMode,
            activeCapGb: gate.activeCapGb,
            fullCapGb: gate.fullCapGb,
          });
          return;
        }
      }

      const incomingCandidates = Array.isArray(body.candidates) ? body.candidates : [];
      const cappedCandidates = incomingCandidates.slice(0, limits.maxCandidatesToAnalyze);
      const templates =
        Array.isArray(body.titleTemplates) && body.titleTemplates.length > 0
          ? body.titleTemplates
          : ['This {{ tag }} Moment is Actually Insane'];

      // Zero-token fast path for Dry Run or Offline Fallback
      if (dryRun || providerMode === 'dry_run' || providerMode === 'offline_fallback') {
        const reason =
          providerMode === 'offline_fallback'
            ? 'offline_fallback'
            : 'dry_run_zero_token_mode';

        await appendRunLog({
          source: 'server',
          category: 'api_analyze',
          level: 'info',
          mode: modeTag,
          dry_run: dryRun,
          provider_mode: providerMode,
          runOutcome: 'completed',
          tokensIn: 0,
          tokensOut: 0,
          summary: `Completed zero-token ${providerMode} analysis for ${cappedCandidates.length} candidates.`,
          details: {
            http_status: 200,
            preset_name: body.presetName ?? 'default',
            framing_template_id: body.framingTemplateId ?? null,
            incoming_candidates: incomingCandidates.length,
            candidates_analyzed: cappedCandidates.length,
            fallback_reason: reason,
            duration_ms: Date.now() - startedAt,
          },
        });

        const rankedDry = [...cappedCandidates].sort(
          (a, b) => (b.signature_grade ?? b.heuristic_score) - (a.signature_grade ?? a.heuristic_score)
        );
        const topDryClusterLabel = rankedDry[0]?.cluster_label || 'Peak Highlights';
        const isFastDry = body.presetName === 'fps_clutch' || body.presetName === 'coop_chaos';
        const pickedCountDry = Math.min(cappedCandidates.length, Math.min(6, limits.maxCandidatesToAnalyze));
        const afkSkippedDry = cappedCandidates.filter((c) => (c.afk_score ?? 0) >= 0.7).length;
        const spokenCountDry = cappedCandidates.filter((c) => Boolean(c.spoken_excerpt?.trim())).length;
        const dryDirectorReport = `Reviewed ${cappedCandidates.length} highlight moments as ${activePersonaName}. Selected the top ${pickedCountDry} clips anchored by "${topDryClusterLabel}" using ${isFastDry ? 'fast-paced flash cuts' : 'hook-first pacing'}${afkSkippedDry > 0 ? `, filtering ${afkSkippedDry} AFK/idle stretch${afkSkippedDry === 1 ? '' : 'es'}` : ''}${spokenCountDry > 0 ? ` and integrating ${spokenCountDry} spoken dialogue moment${spokenCountDry === 1 ? '' : 's'}` : ''}.`;

        res.json({
          narrative_status: providerMode === 'offline_fallback' ? 'fallback' : 'dry_run_verified',
          narrative_fallback_reason: reason,
          tokens: { input: 0, output: 0 },
          candidatesAnalyzed: cappedCandidates.length,
          personaId: activePersonaId,
          personaName: activePersonaName,
          directorReport: dryDirectorReport,
          recommendedSeed: isFastDry ? 'high_energy' : 'hook_first',
          recommendedTransition: isFastDry ? 'flash_cut' : 'crossfade',
          introTitle: topDryClusterLabel.toUpperCase(),
          outroTitle: 'FINAL CUT COMPLETE',
          clip_content: rankedDry.map((c, idx) => ({
            candidate_id: c.id,
            content_type: 'title',
            text: templates[idx % templates.length].replace(/\{\{\s*tag\s*\}\}/g, c.cluster_label || 'Highlight'),
            score: c.signature_grade ?? c.heuristic_score,
            includeInFinalCut: idx < pickedCountDry,
            orderIndex: idx,
            generator: dryRun ? 'dry-run:cluster-director' : `cluster:${body.presetName ?? 'default'}`,
          })),
        });
        return;
      }

      // Custom OpenAI-Compatible Provider Mode (Full Mode only)
      if (providerMode === 'custom_provider') {
        if (!limits.allowLocalAiBridge) {
          await appendRunLog({
            source: 'server',
            category: 'api_analyze',
            level: 'warn',
            mode: modeTag,
            dry_run: false,
            provider_mode: providerMode,
            runOutcome: 'blocked',
            summary: 'Custom Provider request blocked because 1 GB Test Mode is enabled.',
            details: { http_status: 403, duration_ms: Date.now() - startedAt },
          });
          res.status(403).json({
            error: 'Custom Provider mode requires Full Mode (disable 1 GB Test Mode first).',
          });
          return;
        }
        const rawBaseUrl = body.customEndpoint?.baseUrl ?? '';
        const model = (body.customEndpoint?.model ?? '').trim();
        const apiKey = (body.customEndpoint?.apiKey ?? '').trim();

        if (!rawBaseUrl || !model) {
          await appendRunLog({
            source: 'server',
            category: 'provider_error',
            level: 'error',
            mode: modeTag,
            dry_run: false,
            provider_mode: providerMode,
            runOutcome: 'error',
            summary: 'Custom Provider missing required Base URL or Model ID.',
            details: {
              http_status: 400,
              base_url_provided: Boolean(rawBaseUrl),
              model_provided: Boolean(model),
              has_custom_api_key: Boolean(apiKey),
            },
          });
          res.status(400).json({
            error: 'Custom Base URL and Model ID are required for Custom Provider mode.',
          });
          return;
        }

        const safeBaseUrl = validateSafeBaseUrl(rawBaseUrl);
        const endpoint = safeBaseUrl.endsWith('/chat/completions')
          ? safeBaseUrl
          : `${safeBaseUrl}/chat/completions`;

        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        if (apiKey) {
          headers.Authorization = `Bearer ${apiKey}`;
        }

        const validKeyframes = sanitizeIncomingKeyframes(body.keyframes);
        const promptPayload = {
          style: body.narrativePromptStyle ?? 'High-energy gaming highlight titles under 55 chars.',
          preset_name: body.presetName ?? 'default',
          cutting_rules: body.cuttingRules ?? null,
          framing_template_id: body.framingTemplateId ?? null,
          framing_guidance: body.framingGuidance ?? null,
          cluster_summary: Array.isArray(body.clusterSummary) ? body.clusterSummary : [],
          gpu_context: body.gpuSummary ?? null,
          audio_excitement_peaks: Array.isArray(body.audioExcitementPeaks)
            ? body.audioExcitementPeaks.slice(0, 24)
            : [],
          keyframes_attached: validKeyframes.map((kf) => ({
            candidate_id: kf.candidate_id,
            timestamp_sec: kf.timestamp_sec,
          })),
          candidates: cappedCandidates,
        };

        const isLocalEndpoint =
          safeBaseUrl.includes('localhost') ||
          safeBaseUrl.includes('127.0.0.1') ||
          safeBaseUrl.includes('::1');
        const timeoutMs = isLocalEndpoint ? 300_000 : 85_000;
        const systemContent = `${directorSystemInstruction}\nReturn strict JSON matching this shape: {"directorReport":"...","recommendedPreset":"...","recommendedReason":"...","recommendedSeed":"hook_first","recommendedTransition":"flash_cut","introTitle":"...","outroTitle":"...","clip_content":[{"candidate_id":"...","content_type":"title","text":"...","caption":"...","narrative_primary_family":"...","aiScore":92,"includeInFinalCut":true,"orderIndex":0,"suggestedStartSec":12.5,"suggestedEndSec":28.0,"cropPosition":"top|center|bottom","horizontalPosition":"left|center|right"}]}.`;

        const sendCustomRequest = async (includeImages: boolean): Promise<Response> => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          const userContent =
            includeImages && validKeyframes.length > 0
              ? [
                  { type: 'text', text: JSON.stringify(promptPayload) },
                  ...validKeyframes.map((kf) => ({
                    type: 'image_url',
                    image_url: { url: kf.dataUrl },
                  })),
                ]
              : JSON.stringify(promptPayload);

          try {
            return await fetch(endpoint, {
              method: 'POST',
              headers,
              signal: controller.signal,
              body: JSON.stringify({
                model,
                temperature: 0.2,
                response_format: { type: 'json_object' },
                messages: [
                  { role: 'system', content: systemContent },
                  { role: 'user', content: userContent },
                ],
              }),
            });
          } finally {
            clearTimeout(timer);
          }
        };

        let upstream = await sendCustomRequest(validKeyframes.length > 0);
        // If custom text-only model rejects multimodal image_url payload with HTTP 400/422, cleanly retry text-only
        if (!upstream.ok && validKeyframes.length > 0 && (upstream.status === 400 || upstream.status === 422)) {
          upstream = await sendCustomRequest(false);
        }

        if (!upstream.ok) {
          const errText = await upstream.text();
          await appendRunLog({
            source: 'server',
            category: 'provider_error',
            level: 'error',
            mode: modeTag,
            dry_run: false,
            provider_mode: providerMode,
            runOutcome: 'error',
            summary: `Custom provider (${model}) returned HTTP ${upstream.status}.`,
            details: {
              http_status: upstream.status,
              endpoint,
              model,
              has_custom_api_key: Boolean(apiKey),
              upstream_error_preview: errText.slice(0, 400),
              duration_ms: Date.now() - startedAt,
            },
          });
          res.status(upstream.status).json({
            error: `Custom provider returned HTTP ${upstream.status}: ${errText.slice(0, 240)}`,
          });
          return;
        }

        const completion = (await upstream.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const rawText = completion.choices?.[0]?.message?.content ?? '{}';
        const parsed = parseAiJsonWithFallback(rawText, cappedCandidates, 'Highlight Moment');

        const tokensIn = completion.usage?.prompt_tokens ?? 0;
        const tokensOut = completion.usage?.completion_tokens ?? 0;

        await appendRunLog({
          source: 'server',
          category: 'api_analyze',
          level: 'info',
          mode: modeTag,
          dry_run: false,
          provider_mode: providerMode,
          runOutcome: 'completed',
          tokensIn,
          tokensOut,
          summary: `Live Custom Provider (${model}) analyzed ${cappedCandidates.length} candidates (${parsed.parseTier}).`,
          details: {
            http_status: 200,
            endpoint,
            model,
            persona_name: activePersonaName,
            parse_tier: parsed.parseTier,
            audio_peaks_sent: promptPayload.audio_excitement_peaks.length,
            has_custom_api_key: Boolean(apiKey),
            candidates_analyzed: cappedCandidates.length,
            titles_returned: parsed.clip_content.length,
            tokens_in: tokensIn,
            tokens_out: tokensOut,
            duration_ms: Date.now() - startedAt,
          },
        });

        res.json({
          narrative_status:
            parsed.parseTier === 'deterministic_fallback' ? 'fallback' : 'completed',
          narrative_fallback_reason:
            parsed.parseTier === 'deterministic_fallback' ? 'malformed_json_fallback' : null,
          parseTier: parsed.parseTier,
          personaId: activePersonaId,
          personaName: activePersonaName,
          directorReport: parsed.directorReport,
          recommendedPreset: parsed.recommendedPreset,
          recommendedReason: parsed.recommendedReason,
          recommendedSeed: parsed.recommendedSeed,
          recommendedTransition: parsed.recommendedTransition,
          introTitle: parsed.introTitle,
          outroTitle: parsed.outroTitle,
          tokens: {
            input: tokensIn,
            output: tokensOut,
          },
          candidatesAnalyzed: cappedCandidates.length,
          clip_content: parsed.clip_content.map((item) => ({
            candidate_id: item.candidate_id,
            content_type: 'title',
            text: item.text,
            caption: item.caption,
            narrative_primary_family: item.narrative_primary_family,
            score: item.score,
            includeInFinalCut: item.includeInFinalCut,
            orderIndex: item.orderIndex,
            suggestedStartSec: item.suggestedStartSec,
            suggestedEndSec: item.suggestedEndSec,
            cropPosition: item.cropPosition,
            horizontalPosition: item.horizontalPosition,
            generator: `custom:${model}`,
          })),
        });
        return;
      }

      // Server Gemini API Mode (strictly uses server-side process.env.GEMINI_API_KEY)
      if (!process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEY === 'MY_GEMINI_API_KEY') {
        await appendRunLog({
          source: 'server',
          category: 'provider_error',
          level: 'error',
          mode: modeTag,
          dry_run: false,
          provider_mode: providerMode,
          runOutcome: 'error',
          summary: 'Server Gemini call failed because GEMINI_API_KEY is not configured.',
          details: { http_status: 503, duration_ms: Date.now() - startedAt },
        });
        res.status(503).json({
          error:
            'GEMINI_API_KEY is not configured in Settings > Secrets. Switch to Dry Run or Offline Fallback for zero-token operation.',
        });
        return;
      }

      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });

      const audioPeaksForGemini = Array.isArray(body.audioExcitementPeaks)
        ? body.audioExcitementPeaks.slice(0, 24)
        : [];
      const validKeyframes = sanitizeIncomingKeyframes(body.keyframes);

      const textPrompt = JSON.stringify({
        style: body.narrativePromptStyle ?? 'High-energy gaming highlight titles under 55 chars.',
        preset_name: body.presetName ?? 'default',
        cutting_rules: body.cuttingRules ?? null,
        framing_template_id: body.framingTemplateId ?? null,
        framing_guidance: body.framingGuidance ?? null,
        cluster_summary: Array.isArray(body.clusterSummary) ? body.clusterSummary : [],
        gpu_context: body.gpuSummary ?? null,
        audio_excitement_peaks: audioPeaksForGemini,
        keyframes_attached: validKeyframes.map((kf) => ({
          candidate_id: kf.candidate_id,
          timestamp_sec: kf.timestamp_sec,
        })),
        candidates: cappedCandidates,
      });

      const geminiParts: Array<
        { text: string } | { inlineData: { mimeType: string; data: string } }
      > = [{ text: textPrompt }];
      for (const kf of validKeyframes) {
        geminiParts.push({
          inlineData: {
            mimeType: kf.mimeType,
            data: kf.base64Data,
          },
        });
      }

      // Per gemini-api guidelines: never pass deprecated temperature/topP/topK to gemini-4-hydrogen;
      // use thinkingConfig.thinkingLevel + seed for fast deterministic structured JSON output.
      const response = await withTransientRetry(() =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: [{ role: 'user', parts: geminiParts }],
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            seed: 42,
            systemInstruction: directorSystemInstruction,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                directorReport: { type: Type.STRING },
                recommendedPreset: { type: Type.STRING },
                recommendedReason: { type: Type.STRING },
                recommendedSeed: { type: Type.STRING },
                recommendedTransition: { type: Type.STRING },
                introTitle: { type: Type.STRING },
                outroTitle: { type: Type.STRING },
                clip_content: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      candidate_id: { type: Type.STRING },
                      text: { type: Type.STRING },
                      caption: { type: Type.STRING },
                      narrative_primary_family: { type: Type.STRING },
                      aiScore: { type: Type.NUMBER },
                      includeInFinalCut: { type: Type.BOOLEAN },
                      orderIndex: { type: Type.INTEGER },
                      suggestedStartSec: { type: Type.NUMBER },
                      suggestedEndSec: { type: Type.NUMBER },
                      cropPosition: { type: Type.STRING },
                      horizontalPosition: { type: Type.STRING },
                    },
                  },
                },
              },
            },
          },
        })
      );

      const parsed = parseAiJsonWithFallback(
        (response.text ?? '{}').trim(),
        cappedCandidates,
        'Highlight Moment'
      );

      const tokensIn = response.usageMetadata?.promptTokenCount ?? 0;
      const tokensOut = response.usageMetadata?.candidatesTokenCount ?? 0;

      await appendRunLog({
        source: 'server',
        category: 'api_analyze',
        level: 'info',
        mode: modeTag,
        dry_run: false,
        provider_mode: providerMode,
        runOutcome: 'completed',
        tokensIn,
        tokensOut,
        summary: `Live Server Gemini (gemini-4-hydrogen) analyzed ${cappedCandidates.length} candidates with ${validKeyframes.length} vision keyframes (${parsed.parseTier}).`,
        details: {
          http_status: 200,
          model: 'gemini-4-hydrogen',
          persona_name: activePersonaName,
          parse_tier: parsed.parseTier,
          audio_peaks_sent: audioPeaksForGemini.length,
          keyframes_sent: validKeyframes.length,
          candidates_analyzed: cappedCandidates.length,
          titles_returned: parsed.clip_content.length,
          tokens_in: tokensIn,
          tokens_out: tokensOut,
          duration_ms: Date.now() - startedAt,
        },
      });

      res.json({
        narrative_status:
          parsed.parseTier === 'deterministic_fallback' ? 'fallback' : 'completed',
        narrative_fallback_reason:
          parsed.parseTier === 'deterministic_fallback' ? 'malformed_json_fallback' : null,
        parseTier: parsed.parseTier,
        keyframesSent: validKeyframes.length,
        personaId: activePersonaId,
        personaName: activePersonaName,
        directorReport: parsed.directorReport,
        recommendedPreset: parsed.recommendedPreset,
        recommendedReason: parsed.recommendedReason,
        recommendedSeed: parsed.recommendedSeed,
        recommendedTransition: parsed.recommendedTransition,
        introTitle: parsed.introTitle,
        outroTitle: parsed.outroTitle,
        tokens: {
          input: tokensIn,
          output: tokensOut,
        },
        candidatesAnalyzed: cappedCandidates.length,
        clip_content: parsed.clip_content.map((item) => ({
          candidate_id: item.candidate_id,
          content_type: 'title',
          text: item.text,
          caption: item.caption,
          narrative_primary_family: item.narrative_primary_family,
          score: item.score,
          includeInFinalCut: item.includeInFinalCut,
          orderIndex: item.orderIndex,
          suggestedStartSec: item.suggestedStartSec,
          suggestedEndSec: item.suggestedEndSec,
          cropPosition: item.cropPosition,
          horizontalPosition: item.horizontalPosition,
          generator: 'server:gemini-4-hydrogen',
        })),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected server error.';
      await appendRunLog({
        source: 'server',
        category: 'provider_error',
        level: 'error',
        mode: modeTag,
        dry_run: dryRun,
        provider_mode: providerMode,
        runOutcome: 'error',
        summary: `Unhandled error in /api/analyze-candidates: ${message}`,
        details: {
          http_status: 500,
          error_name: error instanceof Error ? error.name : 'UnknownError',
          duration_ms: Date.now() - startedAt,
        },
      });
      res.status(500).json({ error: message });
    }
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        // Same allow-list as the guard above, so Vite's own host check agrees with it.
        allowedHosts: [...hostGuardConfig.allowedHostnames],
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.use((_req, res) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  app.listen(PORT, HOST, () => {
    const logPath = getRunLogFilePath();
    const shownHost = HOST.includes(':') ? `[${HOST}]` : HOST;
    console.log(`Personal Auto Editor server listening on http://${shownHost}:${PORT}`);
    if (!isLoopbackHost(HOST)) {
      console.warn(
        `Warning: HOST=${HOST} lets other devices reach this server, which has no login. ` +
          `Only the names in ALLOWED_HOSTS (plus localhost) are answered: ${[
            ...hostGuardConfig.allowedHostnames,
          ].join(', ')}`
      );
    }
    console.log(`JSON run log active at: ${logPath}`);
    void appendRunLog({
      source: 'server',
      category: 'server_start',
      level: 'info',
      mode: process.env.DEFAULT_TEST_MODE === 'false' ? 'full_mode_50gb' : 'test_mode_1gb',
      summary: `Server started on port ${PORT} (${isProduction ? 'production' : 'development'}).`,
      details: {
        port: PORT,
        host: HOST,
        node_env: isProduction ? 'production' : 'development',
        test_mode_cap_gb: TEST_MODE_CAP_GB,
        full_mode_cap_gb: FULL_MODE_CAP_GB,
        has_server_gemini_key: Boolean(
          process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
        ),
      },
    });
  });
}

createServer();
