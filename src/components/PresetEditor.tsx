import { useState } from 'react';
import { Check, RotateCcw } from 'lucide-react';
import { DEFAULT_PRESETS } from '../config/presets';
import type { PresetConfig } from '../types/cutbench';

interface PresetEditorProps {
  presets: PresetConfig[];
  selectedPresetName: string;
  onSelectPreset: (name: string) => void;
  onSavePreset: (preset: PresetConfig) => void;
}

export function PresetEditor({
  presets,
  selectedPresetName,
  onSelectPreset,
  onSavePreset,
}: PresetEditorProps) {
  const current = presets.find((p) => p.name === selectedPresetName) ?? presets[0];
  const [draft, setDraft] = useState<PresetConfig>(current);
  const [savedNotice, setSavedNotice] = useState<boolean>(false);

  function switchPreset(name: string) {
    onSelectPreset(name);
    const next = presets.find((p) => p.name === name);
    if (next) {
      setDraft(next);
      setSavedNotice(false);
    }
  }

  function handleSave() {
    onSavePreset(draft);
    setSavedNotice(true);
    setTimeout(() => setSavedNotice(false), 1800);
  }

  function handleReset() {
    const factory = DEFAULT_PRESETS.find((p) => p.name === draft.name) ?? DEFAULT_PRESETS[0];
    setDraft(factory);
    onSavePreset(factory);
  }

  return (
    <div className="space-y-6">
      {/* Preset Switcher Bar */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-slate-800 bg-[#111827] px-6 py-4">
        <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-slate-800 bg-[#0B0F17] p-1">
          {presets.map((p) => (
            <button
              key={p.name}
              type="button"
              onClick={() => switchPreset(p.name)}
              className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                p.name === draft.name
                  ? 'bg-slate-800 text-slate-100'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {p.display_name}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={handleReset}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800/80 px-3.5 py-2 text-xs font-medium text-slate-300 hover:bg-slate-700 cursor-pointer whitespace-nowrap"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>Reset Defaults</span>
          </button>
          <button
            type="button"
            onClick={handleSave}
            className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 cursor-pointer whitespace-nowrap"
          >
            {savedNotice ? <Check className="h-3.5 w-3.5" /> : null}
            <span>{savedNotice ? 'Saved to IndexedDB' : 'Save Preset'}</span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Scoring & Signal Weights */}
        <section className="rounded-lg border border-slate-800 bg-[#111827] p-6 space-y-6">
          <div className="border-b border-slate-800 pb-4">
            <h2 className="text-base font-semibold text-slate-100">{draft.display_name}</h2>
            <p className="mt-1 text-xs text-slate-400">{draft.description}</p>
          </div>

          <div className="space-y-4">
            <h3 className="text-xs font-semibold text-slate-300">Scoring Weights</h3>
            {(
              [
                ['hook_strength', 'Hook Strength'],
                ['payoff_strength', 'Payoff Strength'],
                ['reaction_strength', 'Reaction Strength'],
              ] as const
            ).map(([key, label]) => (
              <div key={key} className="space-y-1.5">
                <div className="flex justify-between text-xs">
                  <span className="text-slate-300">{label}</span>
                  <span className="font-mono text-slate-200 tabular-nums">
                    {draft.scoring_weights[key].toFixed(2)}x
                  </span>
                </div>
                <input
                  type="range"
                  min={0.2}
                  max={2.0}
                  step={0.05}
                  value={draft.scoring_weights[key]}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      scoring_weights: {
                        ...draft.scoring_weights,
                        [key]: Number(e.target.value),
                      },
                    })
                  }
                  className="w-full accent-blue-500 cursor-pointer"
                />
              </div>
            ))}
          </div>

          <div className="space-y-4 border-t border-slate-800 pt-5">
            <h3 className="text-xs font-semibold text-slate-300">Signal Weights</h3>
            {(
              [
                ['loudness_spike', 'Loudness Spike (Web Audio / BlobSource)'],
                ['speech_density', 'Speech Density (Transcript)'],
                ['face_reaction', 'Face Presence & Reaction'],
              ] as const
            ).map(([key, label]) => (
              <div key={key} className="space-y-1.5">
                <div className="flex justify-between text-xs">
                  <span className="text-slate-300">{label}</span>
                  <span className="font-mono text-slate-200 tabular-nums">
                    {draft.signal_weights[key].toFixed(2)}x
                  </span>
                </div>
                <input
                  type="range"
                  min={0.2}
                  max={2.0}
                  step={0.05}
                  value={draft.signal_weights[key]}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      signal_weights: {
                        ...draft.signal_weights,
                        [key]: Number(e.target.value),
                      },
                    })
                  }
                  className="w-full accent-blue-500 cursor-pointer"
                />
              </div>
            ))}
          </div>

          {/* Cutting, Pacing & AFK Removal Rules */}
          <div className="space-y-4 border-t border-slate-800 pt-5">
            <h3 className="text-xs font-semibold text-slate-300">
              Cutting, Pacing &amp; AFK Removal Rules
            </h3>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="block text-xs text-slate-400">Pacing Profile</label>
                <select
                  value={draft.cutting_rules.pacing_profile}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      cutting_rules: {
                        ...draft.cutting_rules,
                        pacing_profile: e.target.value as PresetConfig['cutting_rules']['pacing_profile'],
                      },
                    })
                  }
                  className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                >
                  <option value="fast_paced">Fast-Paced Action / FPS (Tight Cuts)</option>
                  <option value="story_rpg">Story RPG / Cutscenes (Narrative Arcs)</option>
                  <option value="afk_cleanup">AFK &amp; Dead-Air Stripper</option>
                  <option value="balanced">Balanced / General</option>
                  <option value="talking_head">Podcast / Tutorial / Talking Head</option>
                </select>
              </div>

              <div className="space-y-1">
                <label className="block text-xs text-slate-400">Recommended Framing Template</label>
                <select
                  value={draft.cutting_rules.recommended_framing_template}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      cutting_rules: {
                        ...draft.cutting_rules,
                        recommended_framing_template: e.target.value as PresetConfig['cutting_rules']['recommended_framing_template'],
                      },
                    })
                  }
                  className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                >
                  <option value="opus_30_70_split">30/70 Facecam + Gameplay Split</option>
                  <option value="reaction_42_58_split">42/58 Reaction-First Split</option>
                  <option value="hud_3tier_stack">3-Tier HUD Stack (Cam + Action + HUD)</option>
                  <option value="action_center_crop">Fast-Paced Crosshair Center Crop</option>
                  <option value="story_cinematic_blur">Story Cinematic Blur-Fit (Keep Subtitles)</option>
                  <option value="clean_matte_fit">Exact Full-Frame Matte Fit</option>
                  <option value="tutorial_screen_pip">Tutorial / Presenter Split</option>
                </select>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-5 text-xs text-slate-300">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.cutting_rules.afk_silence_removal}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      cutting_rules: {
                        ...draft.cutting_rules,
                        afk_silence_removal: e.target.checked,
                      },
                    })
                  }
                  className="accent-blue-500"
                />
                <span>Remove AFK / Dead-Air Silence</span>
              </label>

              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.cutting_rules.preserve_dramatic_pauses}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      cutting_rules: {
                        ...draft.cutting_rules,
                        preserve_dramatic_pauses: e.target.checked,
                      },
                    })
                  }
                  className="accent-blue-500"
                />
                <span>Protect Dramatic / Cutscene Pauses</span>
              </label>
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 text-xs">
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-400">Silence Threshold (dB)</label>
                <input
                  type="number"
                  min={-60}
                  max={-15}
                  value={draft.cutting_rules.silence_threshold_db}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      cutting_rules: {
                        ...draft.cutting_rules,
                        silence_threshold_db: Number(e.target.value) || -38,
                      },
                    })
                  }
                  className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2 py-1.5 font-mono text-slate-100"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-400">Min AFK Gap (s)</label>
                <input
                  type="number"
                  min={1}
                  max={60}
                  value={draft.cutting_rules.min_afk_gap_sec}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      cutting_rules: {
                        ...draft.cutting_rules,
                        min_afk_gap_sec: Math.max(1, Number(e.target.value) || 5),
                      },
                    })
                  }
                  className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2 py-1.5 font-mono text-slate-100"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-400">Min Clip (s)</label>
                <input
                  type="number"
                  min={6}
                  max={120}
                  value={draft.cutting_rules.clip_min_sec}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      cutting_rules: {
                        ...draft.cutting_rules,
                        clip_min_sec: Math.max(6, Number(e.target.value) || 15),
                      },
                    })
                  }
                  className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2 py-1.5 font-mono text-slate-100"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-400">Max Clip (s)</label>
                <input
                  type="number"
                  min={10}
                  max={180}
                  value={draft.cutting_rules.clip_max_sec}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      cutting_rules: {
                        ...draft.cutting_rules,
                        clip_max_sec: Math.max(10, Number(e.target.value) || 55),
                      },
                    })
                  }
                  className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2 py-1.5 font-mono text-slate-100"
                />
              </div>
            </div>
          </div>
        </section>

        {/* Keywords, Templates & AI Style */}
        <section className="rounded-lg border border-slate-800 bg-[#111827] p-6 space-y-5">
          <div className="border-b border-slate-800 pb-4">
            <h2 className="text-base font-semibold text-slate-100">
              Keywords, Fallback Templates &amp; Narrative Style
            </h2>
            <p className="mt-1 text-xs text-slate-400">
              Used directly in Dry Run and Offline Fallback modes, and passed as style context in Full Mode.
            </p>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-300">
              High-Value Trigger Keywords (comma-separated)
            </label>
            <input
              type="text"
              value={draft.keyword_lists.high_value.join(', ')}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  keyword_lists: {
                    ...draft.keyword_lists,
                    high_value: e.target.value
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean),
                  },
                })
              }
              className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-300">
              Fallback Title Templates (one per line, supports {'{{ tag }}'})
            </label>
            <textarea
              rows={4}
              value={draft.title_templates.join('\n')}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  title_templates: e.target.value
                    .split('\n')
                    .map((s) => s.trim())
                    .filter(Boolean),
                })
              }
              className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-300">
              Narrative Prompt Style
            </label>
            <textarea
              rows={3}
              value={draft.ai_settings.narrative_prompt_style}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  ai_settings: {
                    ...draft.ai_settings,
                    narrative_prompt_style: e.target.value,
                  },
                })
              }
              className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
            />
          </div>

          <div className="flex items-center justify-between pt-2 border-t border-slate-800">
            <label className="flex items-center gap-2.5 text-sm text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.ai_settings.use_vision_keyframes}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    ai_settings: {
                      ...draft.ai_settings,
                      use_vision_keyframes: e.target.checked,
                    },
                  })
                }
                className="h-4 w-4 accent-blue-500"
              />
              <span>Include 512px Keyframes in Full Mode</span>
            </label>
            <div className="flex items-center gap-2 text-xs text-slate-400">
              <span>Max LLM Candidates</span>
              <input
                type="number"
                min={3}
                max={25}
                value={draft.ai_settings.max_candidates_for_llm}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    ai_settings: {
                      ...draft.ai_settings,
                      max_candidates_for_llm: Math.max(1, Math.min(25, Number(e.target.value) || 5)),
                    },
                  })
                }
                className="w-16 rounded border border-slate-700 bg-[#0B0F17] px-2 py-1 font-mono text-xs text-slate-100 text-right tabular-nums"
              />
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
