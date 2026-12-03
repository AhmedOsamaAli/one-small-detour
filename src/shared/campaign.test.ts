import test from 'node:test';
import assert from 'node:assert/strict';
import { CHALLENGES } from './challenges.generated.ts';
import { DAILY_REASONING_START, dailyMinimum, dailyPuzzleForDate, findPuzzle, getCatalog, getExpeditions, getPuzzles, STARTER_DAILY_START } from './puzzles.ts';
import { certifyMinimum } from './difficulty.ts';
import { certifyPatchMinimum, evaluatePatchChallenge } from './patchDifficulty.ts';
import { MAX_DAILY_ROCK_FORCED_RATIO, MAX_DAILY_STONE_RATIO, MIN_DAILY_MOVABLE_COVERAGE } from './dailyEngine.ts';
import { reasoningQuality } from './reasoningQuality.ts';
import { roadFingerprint } from './rules.ts';
import { isCatalogEntry, isPuzzle } from './validation.ts';
import { campaignPlaces } from './progression.ts';

test('218 distinct campaign places preserve the original 45 and cover certified minimums 1-15', () => {
  const campaign = getPuzzles();
  assert.equal(campaign.length, 218);
  assert.deepEqual(campaign.slice(0, 45), [...CHALLENGES, ...getExpeditions()]);
  assert.equal(new Set(campaign.map((puzzle) => roadFingerprint(puzzle.board))).size, 218);
  assert.deepEqual([...new Set(campaign.map((puzzle) => puzzle.minimum))].sort((a, b) => (a ?? 0) - (b ?? 0)),
    Array.from({ length: 15 }, (_, index) => index + 1));
  for (const puzzle of campaign) {
    assert.equal(certifyMinimum(puzzle), puzzle.minimum, puzzle.id);
    const publicPuzzle = findPuzzle(puzzle.id);
    assert.equal(isPuzzle(publicPuzzle), true, puzzle.id);
    assert.equal(JSON.stringify(publicPuzzle).includes('witness'), false);
  }
  const catalog = getCatalog();
  assert.equal(catalog.length, 218);
  assert.ok(catalog.every(isCatalogEntry));
  assert.equal(JSON.stringify(catalog).includes('witness'), false);
});

test('daily generation is separate from the campaign and continues beyond 200 editions', () => {
  const campaign = new Set(getPuzzles().map((puzzle) => roadFingerprint(puzzle.board)));
  const daily = new Set<string>();
  for (const offset of [0, 1, 14, 58, 190, 364, 800]) {
    const puzzle = dailyPuzzleForDate(new Date(Date.UTC(2026, 10, 11 + offset, 12)));
    assert.ok(puzzle);
    assert.match(puzzle.id, /^daily-v4-/);
    assert.equal(campaign.has(roadFingerprint(puzzle.board)), false);
    daily.add(roadFingerprint(puzzle.board));
  }
  assert.equal(daily.size, 7);
});

test('the first Practice title stays consistent across catalogs and details without changing the saved route', () => {
  const original = CHALLENGES[0];
  assert.ok(original);
  for (const revision of [1, 2] as const) {
    const first = campaignPlaces(getCatalog(revision))[0];
    assert.ok(first);
    assert.equal(first.title, 'My sunrise');
    assert.equal(first.id, original.id);
    const puzzle = findPuzzle(first.id, revision);
    assert.ok(puzzle);
    assert.equal(puzzle.title, first.title);
    assert.deepEqual(puzzle.board, original.board);
  }
});

test('reasoning Dailies eliminate boulder corridors and produce unique medium-to-hard puzzles across frames', () => {
  const starterStart = Date.parse(`${STARTER_DAILY_START}T12:00:00Z`);
  assert.equal(dailyPuzzleForDate(new Date(starterStart))?.minimum, 3);

  const start = Date.parse(`${DAILY_REASONING_START}T12:00:00Z`);
  const layouts = new Set<string>();
  const frames = new Set<string>();
  for (const offset of [0, 1, 2, 3, 4, 5, 6, 30, 180, 364, 420]) {
    const date = new Date(start + offset * 86_400_000);
    const id = date.toISOString().slice(0, 10);
    const puzzle = dailyPuzzleForDate(date);
    assert.ok(puzzle, id);
    assert.equal(isPuzzle(puzzle), true, id);
    assert.equal(certifyMinimum(puzzle), dailyMinimum(id), id);
    const cert = certifyPatchMinimum(puzzle);
    assert.equal(cert.minimum, puzzle.minimum, id);
    assert.equal(cert.preparationMovesProved, 1, id);
    const quality = reasoningQuality(puzzle);
    assert.ok(quality.stoneRatio <= MAX_DAILY_STONE_RATIO, `${id}: stoneRatio=${quality.stoneRatio}`);
    assert.ok(quality.rockForcedRatio <= MAX_DAILY_ROCK_FORCED_RATIO, `${id}: rockForcedRatio=${quality.rockForcedRatio}`);
    assert.ok(quality.movableCoverage >= MIN_DAILY_MOVABLE_COVERAGE, `${id}: movableCoverage=${quality.movableCoverage}`);
    assert.equal(evaluatePatchChallenge(puzzle, true).status, 'accepted', `${id}: must reject trivial greedy optimum`);
    assert.deepEqual(dailyPuzzleForDate(new Date(`${id}T23:59:59Z`)), puzzle);
    layouts.add(roadFingerprint(puzzle.board));
    frames.add(puzzle.frame ?? 'pair');
  }
  assert.equal(layouts.size, 11);
  assert.deepEqual([...frames].sort(), ['ell', 'pair', 'square', 'strip']);

  const year = Array.from({ length: 365 }, (_, offset) => dailyMinimum(new Date(start + offset * 86_400_000).toISOString().slice(0, 10)));
  assert.ok(year.every((minimum) => minimum >= 4 && minimum <= 7));
  assert.ok(year.filter((minimum) => minimum >= 5).length > year.length * 0.65, 'Most reasoning Dailies should be 5-7 move medium/hard puzzles.');
  assert.ok(year.some((minimum) => minimum === 4), 'Medium 4-move Dailies should appear.');
  assert.ok(year.some((minimum) => minimum === 7), 'Peak 7-move Dailies should appear.');
});
