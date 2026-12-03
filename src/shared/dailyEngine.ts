import { seedOf } from './generation.ts';
import { constructPreparedPatchChallenge } from './patchGeneration.ts';
import type { CampaignFrame } from './patchGeneration.ts';
import { evaluatePatchChallenge } from './patchDifficulty.ts';
import type { PatchEvaluation } from './patchDifficulty.ts';
import { reasoningQuality } from './reasoningQuality.ts';
import type { ReasoningQuality } from './reasoningQuality.ts';
import { MAX_EXCHANGES, RULE_VERSION } from './rules.ts';
import type { Anchor, AuthoredPuzzle, Goal, Swap } from './types.ts';
import { DAILY_REASONING_BANK, DAILY_REASONING_START } from './dailyCampaign.generated.ts';
import type { CompactDailyRecord, CompactWitnessMove } from './dailyCampaign.generated.ts';

export { DAILY_REASONING_START };
export type { CompactDailyRecord };

const DAY_MS = 86_400_000;
const ANCHORS: readonly Anchor[] = ['A', 'B', 'C', 'D', 'E', 'F'];

export const MAX_DAILY_STONE_RATIO = 0.15;
export const MAX_DAILY_ROCK_FORCED_RATIO = 0.25;
export const MIN_DAILY_MOVABLE_COVERAGE = 0.90;

export interface DailyReasoningSpec {
  readonly frame: CampaignFrame;
  readonly minimum: number;
  readonly pairs: readonly number[];
  readonly minBreaking: number;
  readonly tier: 2 | 3 | 4;
}

const WEDNESDAY_FRAMES: readonly CampaignFrame[] = ['pair', 'strip', 'ell', 'square'];

export function dailyReasoningOffset(dateId: string): number {
  return Math.floor((Date.parse(`${dateId}T00:00:00Z`) - Date.parse(`${DAILY_REASONING_START}T00:00:00Z`)) / DAY_MS);
}

export function reasoningDailySpec(dateId: string): DailyReasoningSpec {
  const offset = dailyReasoningOffset(dateId);
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error(`The reasoning Daily schedule starts on ${DAILY_REASONING_START}.`);
  }
  const week = Math.floor(offset / 7);
  const dow = offset % 7;
  if (dow === 0) {
    return week % 2 === 0
      ? { frame: 'pair', minimum: 5, pairs: [10, 11, 12, 13], minBreaking: 1, tier: 3 }
      : { frame: 'pair', minimum: 6, pairs: [12, 13, 14, 16], minBreaking: 1, tier: 3 };
  }
  if (dow === 1) {
    return week % 2 === 0
      ? { frame: 'strip', minimum: 5, pairs: [12, 13, 14, 16], minBreaking: 0, tier: 3 }
      : { frame: 'strip', minimum: 6, pairs: [14, 16, 18, 20], minBreaking: 0, tier: 3 };
  }
  if (dow === 2) {
    const frame: CampaignFrame = week % 2 === 0 ? 'square' : 'ell';
    return week % 3 === 0
      ? { frame, minimum: 6, pairs: [16, 18, 20, 22], minBreaking: 1, tier: 4 }
      : { frame, minimum: 7, pairs: [20, 22, 25, 18], minBreaking: 1, tier: 4 };
  }
  if (dow === 3) {
    return { frame: week % 2 === 0 ? 'ell' : 'square', minimum: 5, pairs: [14, 16, 18, 20], minBreaking: 1, tier: 3 };
  }
  if (dow === 4) {
    return { frame: 'pair', minimum: 4, pairs: [8, 9, 10, 11], minBreaking: 1, tier: 2 };
  }
  if (dow === 5) {
    return { frame: 'strip', minimum: 4, pairs: [10, 11, 12, 13], minBreaking: 0, tier: 2 };
  }
  const wedFrame = WEDNESDAY_FRAMES[week % WEDNESDAY_FRAMES.length] ?? 'pair';
  return week % 2 === 0
    ? { frame: wedFrame, minimum: 7, pairs: [16, 18, 20, 22, 25], minBreaking: 1, tier: 4 }
    : { frame: wedFrame, minimum: 6, pairs: [14, 16, 18, 20, 22], minBreaking: 1, tier: 3 };
}

function frameNote(frame: CampaignFrame): string {
  if (frame === 'strip') return 'Three-tile strips. Every road piece matters — plan your cuts first.';
  if (frame === 'square') return '2 x 2 square patches. Every road piece matters — plan your cuts first.';
  if (frame === 'ell') return '4-tile L patches. Every road piece matters — plan your cuts first.';
  return 'Every road piece matters. Plan your cuts before you swap.';
}

export function packDailyRecord(puzzle: AuthoredPuzzle): CompactDailyRecord {
  const frame: CampaignFrame = puzzle.frame ?? 'pair';
  const homes = puzzle.journey?.length ?? 0;
  if (homes < 2 || homes > ANCHORS.length) throw new Error(`Invalid daily home count for ${puzzle.id}.`);
  const witness: CompactWitnessMove[] = puzzle.witness.map((move) => [
    move.a.row, move.a.col, move.b.row, move.b.col, move.rows, move.cols,
  ]);
  return {
    b: [...puzzle.board],
    f: frame,
    m: puzzle.minimum ?? puzzle.witness.length,
    j: homes,
    w: witness,
  };
}

export function hydrateDailyRecord(record: CompactDailyRecord, dateId: string, chapter: number, title: string): AuthoredPuzzle {
  const journey = ANCHORS.slice(0, record.j);
  const goals: Goal[] = journey.slice(1).map((to, index) => {
    const from = journey[index];
    if (!from) throw new Error('A daily puzzle journey is incomplete.');
    return { from, to };
  });
  const area = record.f === 'pair' ? 2 : record.f === 'strip' ? 3 : 4;
  const witness: Swap[] = record.w.map(([ar, ac, br, bc, rows, cols]) => ({
    a: { row: ar, col: ac },
    b: { row: br, col: bc },
    rows,
    cols,
    ...(record.f === 'ell' ? { kind: 'ell' as const } : {}),
  }));
  return {
    id: `daily-v${RULE_VERSION}-${dateId}`,
    title,
    note: frameNote(record.f),
    theme: 'meadow',
    chapter,
    board: [...record.b],
    area,
    ...(record.f === 'pair' ? {} : { frame: record.f }),
    budget: MAX_EXCHANGES,
    journey,
    goals,
    minimum: record.m,
    witness,
  };
}

export interface GeneratedReasoningDaily {
  puzzle: AuthoredPuzzle;
  evaluation: PatchEvaluation;
  quality: ReasoningQuality;
  seed: number;
  routePairs: number;
}

export function generateReasoningDaily(
  dateId: string,
  chapter: number,
  title: string,
  accept?: (puzzle: AuthoredPuzzle, evaluation: PatchEvaluation, quality: ReasoningQuality) => boolean,
): GeneratedReasoningDaily {
  const spec = reasoningDailySpec(dateId);
  const baseSeed = (seedOf(`detour:daily-reasoning-v1:${dateId}`) % 1_000_000) + 1;
  for (let attempt = 0; attempt < 256; attempt++) {
    const routePairs = spec.pairs[attempt % spec.pairs.length];
    if (routePairs === undefined) throw new Error('The reasoning Daily spec has no route pair template.');
    const seed = baseSeed + attempt * 7919;
    const built = constructPreparedPatchChallenge(spec.frame, spec.minimum, seed, routePairs);
    if (built.status !== 'constructed') continue;
    const state = built.puzzle.board.join('');
    if (!state.includes('h') && !state.includes('v')) continue;
    const graded = evaluatePatchChallenge(built.puzzle, true);
    if (graded.status !== 'accepted') continue;
    if (graded.evaluation.certificate.preparationMovesProved < 1) continue;
    if (attempt < 96 && graded.evaluation.minimumBreakingCuts < spec.minBreaking) continue;
    const quality = reasoningQuality(built.puzzle);
    if (quality.stoneRatio > MAX_DAILY_STONE_RATIO) continue;
    if (quality.rockForcedRatio > MAX_DAILY_ROCK_FORCED_RATIO) continue;
    if (quality.movableCoverage < MIN_DAILY_MOVABLE_COVERAGE) continue;
    const puzzle: AuthoredPuzzle = {
      ...built.puzzle,
      id: `daily-v${RULE_VERSION}-${dateId}`,
      title,
      note: frameNote(spec.frame),
      chapter,
      budget: MAX_EXCHANGES,
    };
    if (accept && !accept(puzzle, graded.evaluation, quality)) continue;
    return { puzzle, evaluation: graded.evaluation, quality, seed, routePairs };
  }
  throw new Error(`Could not construct a certified open-landscape reasoning Daily for ${dateId}.`);
}

export function lookupDailyReasoningRecord(dateId: string): CompactDailyRecord | null {
  const offset = dailyReasoningOffset(dateId);
  if (offset < 0 || offset >= DAILY_REASONING_BANK.length) return null;
  return DAILY_REASONING_BANK[offset] ?? null;
}

export function reasoningDailyMinimum(dateId: string): number {
  const record = lookupDailyReasoningRecord(dateId);
  if (record) return record.m;
  return reasoningDailySpec(dateId).minimum;
}
