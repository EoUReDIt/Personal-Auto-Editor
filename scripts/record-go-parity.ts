/**
 * Records what the TypeScript modules answer for a fixed set of inputs, so the
 * Go port can be checked against them (go test ./internal/parity/).
 * Run: node --experimental-strip-types scripts/record-go-parity.ts
 * No packages are needed: these modules only use plain TypeScript.
 */
import { writeFileSync } from 'node:fs';
import { parseAiJsonWithFallback } from '../src/engine/aiResponseParser.ts';
import { buildDirectorSystemInstruction } from '../src/config/editorPersonas.ts';
import { evaluateFileSizeGate } from '../src/config/featureLimits.ts';

const candidates = [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }];

const parserInputs: string[] = [
  '{"clip_content":[{"candidate_id":"c1","text":"Big play","aiScore":91.5,"includeInFinalCut":true,"orderIndex":0.5,"suggestedStartSec":12.345,"suggestedEndSec":0.125,"cropPosition":"top","horizontalPosition":"left","caption":"  WHAT A SHOT  "}],"recommendedPreset":"fps_clutch","recommendedSeed":"high_energy","recommendedTransition":"flash_cut","introTitle":"  Intro  ","outroTitle":"","directorReport":"Strong opener."}',
  '```json\n{"clip_content":[{"candidate_id":"c2","text":"Fenced","score":40}]}\n```',
  'Sure! Here is the plan: {"clip_content":[{"candidate_id":"c3","text":"Wrapped","aiScore":"high","score":12}],"recommendedPreset":"not_a_preset"} hope that helps',
  'Items: [{"candidate_id":"c1","text":"Array tier","includeInFinalCut":false,"orderIndex":2}] done',
  '[{"candidate_id":"c1","text":"Bare array","cropPosition":"middle","caption":"x"}]',
  '{"clip_content":[{"candidate_id":"","text":"no id"},{"candidate_id":"c1","text":"   "}]}',
  'not json at all',
  '',
  '{"clip_content":[{"candidate_id":"c1","text":"Long","caption":"' + 'c'.repeat(120) + '","narrative_primary_family":"  Clutch  "}],"directorReport":"' + 'r'.repeat(700) + '","introTitle":"' + 'i'.repeat(80) + '"}',
  '{"clip_content":[{"candidate_id":" c2 ","text":"Spaces","suggestedStartSec":1.005,"suggestedEndSec":-2.675,"orderIndex":-1.5}]}',
  '{"clip_content":[{"candidate_id":"c1","text":"😀 emoji","caption":"😀😀"}],"introTitle":"' + '😀'.repeat(40) + '"}',
  '{"clip_content":[{"candidate_id":"c1","text":"first"}]} and later {"x":1}',
];

const parser = parserInputs.map((input) => ({
  input,
  output: parseAiJsonWithFallback(input, candidates, 'Highlight Moment'),
}));

const personaInputs = [
  { personaPrompt: undefined, personaName: undefined },
  { personaPrompt: 'too short', personaName: '  Custom Name  ' },
  { personaPrompt: '  You are a calm documentary editor who loves long takes.  ', personaName: 'Doc Editor' },
  { personaPrompt: 'p'.repeat(3000), personaName: '' },
];
const personas = personaInputs.map((input) => ({
  input: { personaPrompt: input.personaPrompt ?? '', personaName: input.personaName ?? '' },
  output: buildDirectorSystemInstruction(input),
}));

const GB = 1024 * 1024 * 1024;
const sizes = [0, 1, 0.5 * GB, GB, GB + 1, 1.234 * GB, 50 * GB, 50 * GB + 1, 73.555 * GB];
const gates = sizes.flatMap((size) =>
  [true, false].map((testMode) => ({ size, testMode, output: evaluateFileSizeGate(size, testMode) }))
);

writeFileSync(
  new URL('../internal/parity/testdata/typescript-answers.json', import.meta.url),
  `${JSON.stringify({ parser, personas, gates }, null, 2)}\n`
);
console.log(`Recorded ${parser.length} parser, ${personas.length} persona and ${gates.length} size-gate answers.`);
