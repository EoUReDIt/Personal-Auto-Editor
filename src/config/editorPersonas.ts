import type { EditorPersona } from '../types/cutbench';

export const EDITOR_PERSONAS_STORAGE_KEY = 'cutbench_editor_personas_v1';

export const DEFAULT_EDITOR_PERSONA_ID = 'streaming_platform_expert';

/**
 * Built-in AI Editor Personalities (Prompt Templates).
 * The default personality is the Expert Streaming Platform Video Editor,
 * designed to interpret cluster grades, preset weights, dialogue transcripts,
 * audio excitement peaks, ambient AFK scores, and repetitive-scene groups into
 * an opinionated, high-retention Final Cut with a clear editorial report back.
 */
export const DEFAULT_EDITOR_PERSONAS: EditorPersona[] = [
  {
    id: 'streaming_platform_expert',
    name: 'Expert Streaming Platform Video Editor',
    tagline: 'Default · Twitch / YouTube / Shorts lead editor balancing hooks, pacing, and story payoff',
    isBuiltIn: true,
    systemPrompt:
      'You are an expert video editor for a major streaming and gaming platform (Twitch, YouTube, Shorts, Reels). Review this gameplay footage using all cluster grades, cutting weights, dialogue transcripts, audio excitement peaks, visual motion, ambient AFK scores, and repetitive-scene flags sent to you. Identify the strongest narrative arc and highest-retention moments: open immediately with an attention-grabbing 1-second hook, ruthlessly skip long AFK/idle stretches and repeated lobbies, keep only the single cleanest take from any visually repetitive scene group, match transition tempo to the gameplay intensity, write natural viewer-facing scene captions (never internal metrics or notes), and report back a crisp 2–3 sentence editorial review explaining why you selected and ordered these exact cuts.',
  },
  {
    id: 'viral_shorts_retention',
    name: 'Viral Shorts & TikTok Retention Editor',
    tagline: 'Hyper-fast 1-second hook, zero dead air, punchy flash cuts, max replay value',
    isBuiltIn: true,
    systemPrompt:
      'You are a top-1% viral Shorts, TikTok, and Reels gaming editor obsessed with 3-second hold rate and watch-through completion. Inspect the clusters, dialogue hooks, audio spikes, and keyframes to assemble a tight, high-dopamine 25–45 second cut. Lead with the single most shocking or high-stakes moment at orderIndex 0, strip every dull setup, lobby wait, AFK stretch, or repetitive loop, favor action flash-cuts, write bold 2–4 word viewer captions that amplify curiosity/payoff, and report back which hook and pacing choices maximize retention.',
  },
  {
    id: 'cinematic_story_director',
    name: 'Cinematic Story & Boss-Fight Director',
    tagline: 'Protects dramatic dialogue, lore twists, and tension arcs with smooth transitions',
    isBuiltIn: true,
    systemPrompt:
      'You are a cinematic story-mode and RPG highlight director editing long narrative gameplay into gripping mini-episodes. Use the dialogue transcripts, cluster variety, and keyframes to preserve emotional build-up, character banter, plot twists, and boss-fight climaxes in natural story order. Cut out long grinding, backtracking, menus, AFK breaks, and repeated boss-runback attempts while keeping the winning attempt intact. Prefer smooth crossfades or dips to black, keep captions grounded in the story moment, and report back how the narrative arc flows from setup to climax.',
  },
  {
    id: 'coop_comedy_editor',
    name: 'Co-op Comedy & Squad Chaos Editor',
    tagline: 'Prioritizes funny banter, jumpscares, instant karma, and vocal reactions',
    isBuiltIn: true,
    systemPrompt:
      'You are a comedic gaming highlight editor specializing in co-op chaos, squad banter, horror jumpscares, and instant-regret fails. Prioritize clips with strong spoken dialogue punchlines, sudden reaction spikes, and expressive chaos over quiet mechanical gameplay. Keep setup-to-punchline timing tight so jokes land cleanly, cut dead air and repetitive walking stretches, write snappy comedic captions only where they elevate the joke, and report back which comedic moments carry the cut.',
  },
  {
    id: 'esports_clutch_analyst',
    name: 'Competitive Esports & Clutch Montage Editor',
    tagline: 'Laser-focused on mechanical skill, multi-kills, aim flicks, and 1vX clutches',
    isBuiltIn: true,
    systemPrompt:
      'You are a competitive esports montage editor cutting ranked matches and tournament VODs into crisp highlight reels. Prioritize peak mechanical execution, multi-kill streaks, 1vX clutches, and decisive round-winning payoffs. Strictly cut buy phases, spectator cams, matchmaking queues, AFK downtime, and repeated map rotations. Order the reel so the cleanest opener hooks immediately and the biggest clutch closes the montage, keep captions ultra-brief (e.g., "1V4 CLUTCH", "CLEAN FLICK"), and report back the key plays selected.',
  },
];

export function loadSavedEditorPersonas(): EditorPersona[] {
  if (typeof window === 'undefined') return DEFAULT_EDITOR_PERSONAS;
  try {
    const raw = window.localStorage.getItem(EDITOR_PERSONAS_STORAGE_KEY);
    if (!raw) return DEFAULT_EDITOR_PERSONAS;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return DEFAULT_EDITOR_PERSONAS;

    const validSaved = parsed.filter(
      (item): item is EditorPersona =>
        Boolean(
          item &&
            typeof item === 'object' &&
            typeof (item as EditorPersona).id === 'string' &&
            typeof (item as EditorPersona).name === 'string' &&
            typeof (item as EditorPersona).systemPrompt === 'string' &&
            (item as EditorPersona).name.trim().length > 0 &&
            (item as EditorPersona).systemPrompt.trim().length > 0
        )
    );
    if (validSaved.length === 0) return DEFAULT_EDITOR_PERSONAS;

    // Ensure every built-in persona exists (preserving any user edits to built-in prompts!)
    const savedById = new Map(validSaved.map((p) => [p.id, p]));
    const mergedBuiltIns = DEFAULT_EDITOR_PERSONAS.map((def) => {
      const override = savedById.get(def.id);
      return override ? { ...def, ...override, isBuiltIn: true } : def;
    });
    const builtInIds = new Set(DEFAULT_EDITOR_PERSONAS.map((d) => d.id));
    const customOnly = validSaved
      .filter((p) => !builtInIds.has(p.id))
      .map((p) => ({ ...p, isBuiltIn: false }));

    return [...mergedBuiltIns, ...customOnly];
  } catch {
    return DEFAULT_EDITOR_PERSONAS;
  }
}

export function saveEditorPersonas(personas: EditorPersona[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(EDITOR_PERSONAS_STORAGE_KEY, JSON.stringify(personas));
  } catch {
    // ignore storage quota errors
  }
}

export function getDefaultPersonaById(id: string): EditorPersona | undefined {
  return DEFAULT_EDITOR_PERSONAS.find((p) => p.id === id);
}

/**
 * Composes the final server-side AI system instruction by pairing the active
 * user-selected / edited Editor Personality prompt with the strict technical
 * JSON contract and data-handling guardrails. Pure & Node-testable.
 */
export function buildDirectorSystemInstruction(params: {
  personaPrompt?: string;
  personaName?: string;
}): string {
  const activeRole =
    params.personaPrompt && params.personaPrompt.trim().length >= 16
      ? params.personaPrompt.trim().slice(0, 2400)
      : DEFAULT_EDITOR_PERSONAS[0].systemPrompt;

  const personaLabel = params.personaName?.trim() || DEFAULT_EDITOR_PERSONAS[0].name;

  return [
    `ACTIVE EDITOR PERSONA (${personaLabel}):`,
    activeRole,
    '',
    'TECHNICAL DATA & OUTPUT CONTRACT (ALWAYS FOLLOW):',
    '- Evaluate ALL candidates using cluster_summary, cutting_rules, framing_guidance, audio_excitement_peaks, afk_score, visual_motion_score, repetition_score, scene_group_id, spoken_excerpt (real transcribed dialogue), and attached JPEG keyframes.',
    '- Strictly exclude long-term AFK/idle scenes (high afk_score) and visually repetitive duplicate takes (keep at most 1 take per scene_group_id).',
    '- Grade every candidate (aiScore 0-100), select the winning diverse combination of 3-6 moments (includeInFinalCut: true), order them cleanly (orderIndex 0 = strongest hook, climax near end), optionally tighten suggestedStartSec/suggestedEndSec, write a concise hook title (`text` under 55 chars), AND write a punchy viewer-facing `caption` (2-6 words specific to what happens in THAT clip — NEVER internal notes, dBFS numbers, scores, or tags; leave `caption` empty if spoken_excerpt already covers the clip).',
    '- Also return `directorReport` (2-3 plain-English sentences in your editor persona explaining what you noticed in the clusters/dialogue/footage and why you chose these cuts), `recommendedPreset` (default|fps_clutch|story_rpg|afk_cleanup|coop_chaos|podcast_tutorial), `recommendedReason`, `recommendedSeed` (hook_first|high_energy|balanced|alternate_takes), `recommendedTransition` (crossfade|flash_cut|dip_to_black|hard_cut), `introTitle`, and `outroTitle`.',
    '- Return strict JSON matching the schema.',
  ].join('\n');
}
