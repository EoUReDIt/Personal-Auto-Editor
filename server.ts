import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

interface CandidateInput {
  id: string;
  start_sec: number;
  end_sec: number;
  heuristic_score: number;
  loudness_db: number;
  face_presence_ratio: number;
  transcript_text?: string;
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
  audioExcitementPeaks?: Array<{ sec: number; rmsDb: number; relativeSpikeDb: number }>;
  candidates?: CandidateInput[];
  customEndpoint?: {
    baseUrl?: string;
    model?: string;
    apiKey?: string;
  };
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

  app.post('/api/analyze-candidates', async (req, res) => {
    const startedAt = Date.now();
    const body = (req.body ?? {}) as AnalyzeRequestBody;
    const isTestMode = Boolean(body.testMode ?? true);
    const dryRun = Boolean(body.dryRun ?? true);
    const providerMode = body.providerMode ?? 'dry_run';
    const modeTag = isTestMode ? 'test_mode_1gb' : 'full_mode_50gb';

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

        res.json({
          narrative_status: providerMode === 'offline_fallback' ? 'fallback' : 'dry_run_verified',
          narrative_fallback_reason: reason,
          tokens: { input: 0, output: 0 },
          candidatesAnalyzed: cappedCandidates.length,
          clip_content: cappedCandidates.map((c, idx) => ({
            candidate_id: c.id,
            content_type: 'title',
            text: templates[idx % templates.length].replace(/\{\{\s*tag\s*\}\}/g, 'Highlight'),
            generator: dryRun ? 'dry-run:template' : `template:${body.presetName ?? 'default'}`,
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

        const promptPayload = {
          style: body.narrativePromptStyle ?? 'High-energy gaming highlight titles under 55 chars.',
          preset_name: body.presetName ?? 'default',
          cutting_rules: body.cuttingRules ?? null,
          framing_template_id: body.framingTemplateId ?? null,
          framing_guidance: body.framingGuidance ?? null,
          audio_excitement_peaks: Array.isArray(body.audioExcitementPeaks)
            ? body.audioExcitementPeaks.slice(0, 24)
            : [],
          candidates: cappedCandidates,
        };

        const isLocalEndpoint =
          safeBaseUrl.includes('localhost') ||
          safeBaseUrl.includes('127.0.0.1') ||
          safeBaseUrl.includes('::1');
        const timeoutMs = isLocalEndpoint ? 300_000 : 85_000;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);

        let upstream: Response;
        try {
          upstream = await fetch(endpoint, {
            method: 'POST',
            headers,
            signal: controller.signal,
            body: JSON.stringify({
              model,
              temperature: 0.2,
              response_format: { type: 'json_object' },
              messages: [
                {
                  role: 'system',
                  content:
                    'You are Personal Auto Editor Narrative AI. Respect cutting_rules (pacing, AFK/silence removal, dramatic pause protection), framing_guidance, and audio_excitement_peaks (loudness/laughter spikes even during visually calm frames). Return strict JSON: {"clip_content":[{"candidate_id":"...","content_type":"title","text":"...","narrative_primary_family":"...","cropPosition":"top|center|bottom","horizontalPosition":"left|center|right"}]}.',
                },
                { role: 'user', content: JSON.stringify(promptPayload) },
              ],
            }),
          });
        } finally {
          clearTimeout(timer);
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
          tokens: {
            input: tokensIn,
            output: tokensOut,
          },
          candidatesAnalyzed: cappedCandidates.length,
          clip_content: parsed.clip_content.map((item) => ({
            candidate_id: item.candidate_id,
            content_type: 'title',
            text: item.text,
            narrative_primary_family: item.narrative_primary_family,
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

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: JSON.stringify({
          style: body.narrativePromptStyle ?? 'High-energy gaming highlight titles under 55 chars.',
          preset_name: body.presetName ?? 'default',
          cutting_rules: body.cuttingRules ?? null,
          framing_template_id: body.framingTemplateId ?? null,
          framing_guidance: body.framingGuidance ?? null,
          audio_excitement_peaks: audioPeaksForGemini,
          candidates: cappedCandidates,
        }),
        config: {
          temperature: 0.2,
          systemInstruction:
            'You are Personal Auto Editor Narrative AI. Score each video highlight candidate respecting cutting_rules (fast-paced action vs. story dialogue preservation vs. AFK/dead-air removal), framing_guidance, and audio_excitement_peaks (catch audio/laughter reactions even when frames look calm). Return punchy titles and crop hints matching the requested JSON schema.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              clip_content: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    candidate_id: { type: Type.STRING },
                    text: { type: Type.STRING },
                    narrative_primary_family: { type: Type.STRING },
                    cropPosition: { type: Type.STRING },
                    horizontalPosition: { type: Type.STRING },
                  },
                },
              },
            },
          },
        },
      });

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
        summary: `Live Server Gemini (gemini-4-hydrogen) analyzed ${cappedCandidates.length} candidates (${parsed.parseTier}).`,
        details: {
          http_status: 200,
          model: 'gemini-4-hydrogen',
          parse_tier: parsed.parseTier,
          audio_peaks_sent: audioPeaksForGemini.length,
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
        tokens: {
          input: tokensIn,
          output: tokensOut,
        },
        candidatesAnalyzed: cappedCandidates.length,
        clip_content: parsed.clip_content.map((item) => ({
          candidate_id: item.candidate_id,
          content_type: 'title',
          text: item.text,
          narrative_primary_family: item.narrative_primary_family,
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
      server: { middlewareMode: true },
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

  app.listen(PORT, '0.0.0.0', () => {
    const logPath = getRunLogFilePath();
    console.log(`Personal Auto Editor server listening on http://0.0.0.0:${PORT}`);
    console.log(`JSON run log active at: ${logPath}`);
    void appendRunLog({
      source: 'server',
      category: 'server_start',
      level: 'info',
      mode: process.env.DEFAULT_TEST_MODE === 'false' ? 'full_mode_50gb' : 'test_mode_1gb',
      summary: `Server started on port ${PORT} (${isProduction ? 'production' : 'development'}).`,
      details: {
        port: PORT,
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
