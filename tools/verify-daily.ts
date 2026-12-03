import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { structuralPuzzleIdentity } from '../src/shared/campaignCurriculum.ts';
import { MAX_DAILY_ROCK_FORCED_RATIO, MAX_DAILY_STONE_RATIO, MIN_DAILY_MOVABLE_COVERAGE } from '../src/shared/dailyEngine.ts';
import { certifyMinimum } from '../src/shared/difficulty.ts';
import { certifyPatchMinimum, evaluatePatchChallenge } from '../src/shared/patchDifficulty.ts';
import { DAILY_REASONING_START, dailyMinimum, dailyPuzzleForDate, editionForDate, getPuzzles, nextReset, puzzleDate, STARTER_DAILY_START } from '../src/shared/puzzles.ts';
import { reasoningQuality } from '../src/shared/reasoningQuality.ts';
import { MAX_EXCHANGES, roadFingerprint, RULE_VERSION, validateRepair } from '../src/shared/rules.ts';
import { BIOME_ORDER } from '../src/shared/biomes.ts';

if (process.argv.length > 3) throw new Error('Usage: npm run verify:daily -- [YYYY-MM-DD]');
const start = process.argv[2] ?? new Date().toISOString().slice(0, 10);
const startDate = puzzleDate(start);
assert.ok(startDate, 'The verification start must be a valid UTC date: YYYY-MM-DD.');
const days = 365;
const dayMs = 86_400_000;
const terrain = new Map<string, string>();
const roads = new Map<string, string>();
const identities = new Map<string, string>();
const practice = getPuzzles(3);
const activePractice = practice.filter((puzzle) => !puzzle.archived);
const archivedPractice = practice.filter((puzzle) => puzzle.archived);
const campaignRoads = new Set(practice.map((puzzle) => roadFingerprint(puzzle.board)));
const campaignIdentities = new Set(practice.map((puzzle) => structuralPuzzleIdentity(puzzle.board).key));
assert.equal(activePractice.length, 1000, 'The revised campaign must contain 1,000 active stops.');
assert.equal(archivedPractice.length, getPuzzles(2).length, 'Every replaced original and revised route must remain replayable.');
assert.equal(campaignRoads.size, practice.length, 'Active and archived Practice routes must have distinct road decisions.');
const paving = new Set<string>();
const repaired = new Set<string>();
const fingerprints: string[] = [];
const difficulties: Record<string, number> = {};
const frames: Record<string, number> = {};
const themes = new Set<string>();
let maxStoneRatio = 0;
let maxRockForcedRatio = 0;
let minMovableCoverage = 1;
let reasoningEditions = 0;
let nonGreedyCount = 0;
let slowestMs = 0;
const began = performance.now();

for (let offset = 0; offset < days; offset++) {
  const date: Date = new Date(startDate.getTime() + offset * dayMs);
  const id: string = date.toISOString().slice(0, 10);
  const before = performance.now();
  const puzzle = dailyPuzzleForDate(date);
  slowestMs = Math.max(slowestMs, performance.now() - before);
  assert.ok(puzzle, `${id}: no daily puzzle was returned.`);
  assert.ok(puzzle.journey, `${id}: the ordered stops are missing.`);
  assert.equal(puzzle.id, `daily-v${RULE_VERSION}-${id}`);
  const minimum = certifyMinimum(puzzle);
  assert.equal(minimum, puzzle.minimum, `${id}: the difficulty is not certified.`);
  if (id >= STARTER_DAILY_START) {
    assert.equal(minimum, dailyMinimum(id), `${id}: the Daily must match its shared schedule.`);
  }
  const quality = reasoningQuality(puzzle);
  maxStoneRatio = Math.max(maxStoneRatio, quality.stoneRatio);
  maxRockForcedRatio = Math.max(maxRockForcedRatio, quality.rockForcedRatio);
  minMovableCoverage = Math.min(minMovableCoverage, quality.movableCoverage);
  if (id >= DAILY_REASONING_START) {
    reasoningEditions++;
    assert.ok(minimum >= 4 && minimum <= 7, `${id}: reasoning Daily minimum must be 4..7, got ${minimum}.`);
    assert.ok(quality.stoneRatio <= MAX_DAILY_STONE_RATIO, `${id}: boulder corridor detected (stoneRatio=${quality.stoneRatio}).`);
    assert.ok(quality.rockForcedRatio <= MAX_DAILY_ROCK_FORCED_RATIO, `${id}: stone-forced route detected (rockForcedRatio=${quality.rockForcedRatio}).`);
    assert.ok(quality.movableCoverage >= MIN_DAILY_MOVABLE_COVERAGE, `${id}: separated stock detected (movableCoverage=${quality.movableCoverage}).`);
    const cert = certifyPatchMinimum(puzzle);
    assert.equal(cert.minimum, minimum, `${id}: patch minimum proof disagrees.`);
    assert.equal(cert.preparationMovesProved, 1, `${id}: reasoning Daily must prove a preparation move.`);
    const graded = evaluatePatchChallenge(puzzle, true);
    assert.equal(graded.status, 'accepted', `${id}: failed non-greedy planning check (${graded.status === 'rejected' ? graded.reason : ''}).`);
    nonGreedyCount++;
  }
  assert.equal(puzzle.budget, MAX_EXCHANGES, `${id}: long attempts are not supported.`);
  const solution = validateRepair(puzzle, 'daily', puzzle.witness);
  assert.equal(solution.swaps, minimum, `${id}: the authoritative replay disagrees.`);
  const layout = puzzle.board.join('/');
  const road = roadFingerprint(puzzle.board);
  const identity = structuralPuzzleIdentity(puzzle.board).key;
  assert.equal(terrain.has(layout), false, `${id}: identical terrain to ${terrain.get(layout)}.`);
  assert.equal(roads.has(road), false, `${id}: identical road decisions to ${roads.get(road)}.`);
  assert.equal(identities.has(identity), false, `${id}: identical structural identity to ${identities.get(identity)}.`);
  assert.equal(campaignRoads.has(road), false, `${id}: the daily repeats a campaign map.`);
  assert.equal(campaignIdentities.has(identity), false, `${id}: the daily repeats a campaign structural identity.`);
  terrain.set(layout, id);
  roads.set(road, id);
  identities.set(identity, id);
  paving.add(road.replace(/[A-Fhv]/g, 'o').replace(/x/g, '.'));
  repaired.add(roadFingerprint(solution.board).replace(/[A-Fhv]/g, 'o').replace(/x/g, '.'));
  themes.add(puzzle.theme);
  const frameKey = puzzle.frame ?? 'pair';
  frames[frameKey] = (frames[frameKey] ?? 0) + 1;
  difficulties[String(puzzle.minimum)] = (difficulties[String(puzzle.minimum)] ?? 0) + 1;
  fingerprints.push(createHash('sha256').update(JSON.stringify(puzzle)).digest('hex'));
  const midnight = new Date(`${id}T00:00:00Z`);
  const late = editionForDate(new Date(`${id}T23:59:59.999Z`));
  assert.ok(late, `${id}: the public edition is missing.`);
  assert.equal(late.id, id, `${id}: the daily edition changed before UTC midnight.`);
  assert.deepEqual(late.puzzle.board, puzzle.board);
  assert.equal('witness' in late.puzzle, false, `${id}: a solution leaked into the public edition.`);
  assert.equal(nextReset(date), new Date(midnight.getTime() + dayMs).toISOString());
  if ((offset + 1) % 60 === 0) console.log(`Checked ${offset + 1}/${days} daily editions.`);
}

// The 48-entry cache cannot retain a year's puzzles: this forward second pass
// checks independently regenerated/rehydrated content rather than comparing cached objects.
for (let offset = 0; offset < days; offset++) {
  const date: Date = new Date(startDate.getTime() + offset * dayMs);
  const puzzle = dailyPuzzleForDate(date);
  assert.ok(puzzle);
  const fingerprint = createHash('sha256').update(JSON.stringify(puzzle)).digest('hex');
  assert.equal(fingerprint, fingerprints[offset], `${date.toISOString()}: regeneration changed the daily puzzle.`);
}
assert.deepEqual([...themes].sort(), [...BIOME_ORDER].sort(), 'The year did not cover exactly the approved landscape themes.');
console.log(JSON.stringify({
  from: start,
  through: new Date(startDate.getTime() + (days - 1) * dayMs).toISOString().slice(0, 10),
  editions: days,
  reasoningEditions,
  nonGreedyCount,
  distinctTerrain: terrain.size,
  distinctRoadAndStopLayouts: roads.size,
  distinctStructuralIdentities: identities.size,
  campaignPlaces: activePractice.length,
  archivedPracticePlaces: archivedPractice.length,
  distinctPlayablePracticeLayouts: campaignRoads.size,
  dailyCampaignRepeats: 0,
  distinctPavingMasks: paving.size,
  distinctRepairedRoadPatterns: repaired.size,
  frames,
  difficulties,
  maxStoneRatio: +maxStoneRatio.toFixed(4),
  maxRockForcedRatio: +maxRockForcedRatio.toFixed(4),
  minMovableCoverage: +minMovableCoverage.toFixed(4),
  themes: [...themes],
  independentlyRegenerated: days,
  slowestColdGenerationMs: Number(slowestMs.toFixed(2)),
  totalMs: Math.round(performance.now() - began),
  publicSolutionsExposed: false,
}, null, 2));
