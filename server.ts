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
    });
  });

  app.post('/api/analyze-candidates', async (req, res) => {
    try {
      const body = (req.body ?? {}) as AnalyzeRequestBody;
      const isTestMode = Boolean(body.testMode ?? true);
      const dryRun = Boolean(body.dryRun ?? true);
      const providerMode = body.providerMode ?? 'dry_run';
      const limits = getFeatureLimits(isTestMode);

      if (typeof body.sourceSizeBytes === 'number' && body.sourceSizeBytes > 0) {
        const gate = evaluateFileSizeGate(body.sourceSizeBytes, isTestMode);
        if (!gate.allowed) {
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
          res.status(403).json({
            error: 'Custom Provider mode requires Full Mode (disable 1 GB Test Mode first).',
          });
          return;
        }
        const rawBaseUrl = body.customEndpoint?.baseUrl ?? '';
        const model = (body.customEndpoint?.model ?? '').trim();
        const apiKey = (body.customEndpoint?.apiKey ?? '').trim();

        if (!rawBaseUrl || !model) {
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
          candidates: cappedCandidates,
        };

        const upstream = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model,
            response_format: { type: 'json_object' },
            messages: [
              {
                role: 'system',
                content:
                  'You are Personal Auto Editor Narrative AI. Return strict JSON: {"clip_content":[{"candidate_id":"...","content_type":"title","text":"...","narrative_primary_family":"..."}]}.',
              },
              { role: 'user', content: JSON.stringify(promptPayload) },
            ],
          }),
        });

        if (!upstream.ok) {
          const errText = await upstream.text();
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
        const parsed = JSON.parse(rawText) as {
          clip_content?: Array<{
            candidate_id: string;
            content_type?: string;
            text: string;
            narrative_primary_family?: string;
          }>;
        };

        res.json({
          narrative_status: 'completed',
          narrative_fallback_reason: null,
          tokens: {
            input: completion.usage?.prompt_tokens ?? 0,
            output: completion.usage?.completion_tokens ?? 0,
          },
          candidatesAnalyzed: cappedCandidates.length,
          clip_content: (parsed.clip_content ?? []).map((item) => ({
            candidate_id: item.candidate_id,
            content_type: 'title',
            text: item.text,
            generator: `custom:${model}`,
          })),
        });
        return;
      }

      // Server Gemini API Mode (strictly uses server-side process.env.GEMINI_API_KEY)
      if (!process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEY === 'MY_GEMINI_API_KEY') {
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

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: JSON.stringify({
          style: body.narrativePromptStyle ?? 'High-energy gaming highlight titles under 55 chars.',
          candidates: cappedCandidates,
        }),
        config: {
          systemInstruction:
            'You are Personal Auto Editor Narrative AI. Score each gameplay highlight candidate and return punchy titles matching the requested JSON schema.',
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
                  },
                },
              },
            },
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        clip_content?: Array<{
          candidate_id: string;
          text: string;
          narrative_primary_family?: string;
        }>;
      };

      res.json({
        narrative_status: 'completed',
        narrative_fallback_reason: null,
        tokens: {
          input: response.usageMetadata?.promptTokenCount ?? 0,
          output: response.usageMetadata?.candidatesTokenCount ?? 0,
        },
        candidatesAnalyzed: cappedCandidates.length,
        clip_content: (parsed.clip_content ?? []).map((item) => ({
          candidate_id: item.candidate_id,
          content_type: 'title',
          text: item.text,
          generator: 'server:gemini-4-hydrogen',
        })),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected server error.';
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
    app.get('/{*splat}', (_req, res) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Personal Auto Editor server listening on http://0.0.0.0:${PORT}`);
  });
}

createServer();
