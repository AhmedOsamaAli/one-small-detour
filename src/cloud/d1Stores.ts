import { GUIDE_TOPICS, isGuideTopic } from '../shared/guidance.ts';
import { emptyPracticeSnapshot, isPracticeSnapshot, normalizePracticeState } from '../shared/practiceProgress.ts';
import type { PracticeSnapshot, PracticeState } from '../shared/practiceProgress.ts';
import { getStandalonePracticeCatalog } from '../shared/puzzles.ts';
import { RuleError } from '../shared/rules.ts';
import type { GuideTopic, ScoreRecord } from '../shared/types.ts';
import { isScoreRecord } from '../shared/validation.ts';
import { ATTEMPTS_PER_PLAYER, isAttemptCompletion, isAttemptRecord } from '../server/attempts.ts';
import type { AttemptCompletion, AttemptRecord, AttemptStore } from '../server/attempts.ts';
import { chooseFirstDaily, firstDailyKey, firstDailyLock } from '../server/firstDaily.ts';
import type { DailyWrite, FirstDailyStatus } from '../server/firstDaily.ts';
import type { GuideStore } from '../server/guides.ts';
import { mergedPractice } from '../server/practiceProgress.ts';
import type { PracticeStore } from '../server/practiceProgress.ts';
import { scoreField } from '../server/service.ts';
import type { ScoreStore } from '../server/service.ts';
import type { D1DatabaseLike } from './d1Types.ts';

function editionFromScoreKey(key: string): string {
  const parts = key.split(':');
  return parts[2] ?? '';
}

export class D1ScoreStore implements ScoreStore {
  private readonly db: D1DatabaseLike;
  constructor(db: D1DatabaseLike) { this.db = db; }

  async list(key: string): Promise<ScoreRecord[]> {
    const { results } = await this.db
      .prepare('SELECT record_json FROM scores WHERE score_key = ?')
      .bind(key)
      .all<{ record_json: string }>();
    return results.map((row) => {
      const value: unknown = JSON.parse(row.record_json);
      if (!isScoreRecord(value)) throw new Error('A village-board record is invalid.');
      return value;
    });
  }

  async firstStatus(key: string, userId: string): Promise<FirstDailyStatus> {
    if (!firstDailyKey(key)) return 'eligible';
    const row = await this.db
      .prepare('SELECT lock_json FROM first_daily_locks WHERE score_key = ? AND user_id = ?')
      .bind(key, userId)
      .first<{ lock_json: string }>();
    const lock = firstDailyLock(row?.lock_json, userId);
    if (lock) return 'removed' in lock ? 'removed' : 'replay';
    const existing = await this.db
      .prepare('SELECT 1 AS found FROM scores WHERE score_key = ? AND user_id = ? LIMIT 1')
      .bind(key, userId)
      .first<{ found: number }>();
    return existing ? 'replay' : 'eligible';
  }

  async put(key: string, record: ScoreRecord, solveId?: string): Promise<DailyWrite | void> {
    const now = new Date().toISOString();
    if (!firstDailyKey(key)) {
      await this.db
        .prepare('INSERT OR REPLACE INTO scores (score_key, score_field, user_id, edition, record_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(key, scoreField(record), record.userId, editionFromScoreKey(key), JSON.stringify(record), now)
        .run();
      return;
    }
    const lockRow = await this.db
      .prepare('SELECT lock_json FROM first_daily_locks WHERE score_key = ? AND user_id = ?')
      .bind(key, record.userId)
      .first<{ lock_json: string }>();
    const previous = firstDailyLock(lockRow?.lock_json, record.userId);
    let baseline: ScoreRecord | null = null;
    if (!previous) {
      const existing = await this.list(key);
      const mine = existing.filter((entry) => entry.userId === record.userId);
      if (mine.length) {
        mine.sort((a, b) => a.swaps - b.swaps || (a.solveMs ?? 0) - (b.solveMs ?? 0) || a.footprint - b.footprint || a.submittedAt.localeCompare(b.submittedAt));
        baseline = mine[0] ?? null;
      }
    }
    const chosen = chooseFirstDaily(previous, baseline, record, solveId ?? null);
    const statements = [
      this.db
        .prepare('INSERT OR REPLACE INTO first_daily_locks (score_key, user_id, lock_json) VALUES (?, ?, ?)')
        .bind(key, record.userId, JSON.stringify(chosen.lock)),
    ];
    if (chosen.record && chosen.ranking === 'recorded') {
      statements.push(
        this.db
          .prepare('INSERT OR REPLACE INTO scores (score_key, score_field, user_id, edition, record_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(key, scoreField(chosen.record), chosen.record.userId, editionFromScoreKey(key), JSON.stringify(chosen.record), now),
      );
    }
    await this.db.batch(statements);
    return { ranking: chosen.ranking };
  }

  async updatePlayerName(userId: string, name: string): Promise<void> {
    const { results } = await this.db
      .prepare('SELECT score_key, score_field, record_json FROM scores WHERE user_id = ?')
      .bind(userId)
      .all<{ score_key: string; score_field: string; record_json: string }>();
    const statements = [];
    for (const row of results) {
      const parsed: unknown = JSON.parse(row.record_json);
      if (!isScoreRecord(parsed)) continue;
      statements.push(
        this.db
          .prepare('UPDATE scores SET record_json = ? WHERE score_key = ? AND score_field = ?')
          .bind(JSON.stringify({ ...parsed, name }), row.score_key, row.score_field),
      );
    }
    const locks = await this.db
      .prepare('SELECT score_key, lock_json FROM first_daily_locks WHERE user_id = ?')
      .bind(userId)
      .all<{ score_key: string; lock_json: string }>();
    for (const row of locks.results) {
      const lock = firstDailyLock(row.lock_json, userId);
      if (lock && !('removed' in lock)) {
        statements.push(
          this.db
            .prepare('UPDATE first_daily_locks SET lock_json = ? WHERE score_key = ? AND user_id = ?')
            .bind(JSON.stringify({ ...lock, record: { ...lock.record, name } }), row.score_key, userId),
        );
      }
    }
    if (statements.length) await this.db.batch(statements);
  }

  async erase(userId: string): Promise<void> {
    const { results } = await this.db
      .prepare('SELECT DISTINCT score_key FROM scores WHERE user_id = ?')
      .bind(userId)
      .all<{ score_key: string }>();
    const statements = [
      this.db.prepare('DELETE FROM scores WHERE user_id = ?').bind(userId),
    ];
    for (const row of results) {
      if (firstDailyKey(row.score_key)) {
        statements.push(
          this.db
            .prepare('INSERT OR REPLACE INTO first_daily_locks (score_key, user_id, lock_json) VALUES (?, ?, ?)')
            .bind(row.score_key, userId, JSON.stringify({ removed: true })),
        );
      }
    }
    await this.db.batch(statements);
  }

  async purge(userId: string): Promise<void> {
    await this.db.batch([
      this.db.prepare('DELETE FROM scores WHERE user_id = ?').bind(userId),
      this.db.prepare('DELETE FROM first_daily_locks WHERE user_id = ?').bind(userId),
    ]);
  }
}

export class D1AttemptStore implements AttemptStore {
  private readonly db: D1DatabaseLike;
  private readonly now: () => number;

  constructor(db: D1DatabaseLike, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  async create(attempt: AttemptRecord): Promise<void> {
    const now = this.now();
    await this.db.prepare('DELETE FROM attempts WHERE user_id = ? AND expires_at <= ?').bind(attempt.userId, now).run();
    const { results } = await this.db
      .prepare('SELECT id, expires_at FROM attempts WHERE user_id = ? ORDER BY expires_at ASC')
      .bind(attempt.userId)
      .all<{ id: string; expires_at: number }>();
    const overflow = results.slice(0, Math.max(0, results.length - ATTEMPTS_PER_PLAYER + 1));
    const statements = overflow.flatMap((row) => [
      this.db.prepare('DELETE FROM attempt_completions WHERE attempt_id = ?').bind(row.id),
      this.db.prepare('DELETE FROM attempts WHERE id = ?').bind(row.id),
    ]);
    statements.push(
      this.db
        .prepare('INSERT INTO attempts (id, user_id, edition, record_json, expires_at) VALUES (?, ?, ?, ?, ?)')
        .bind(attempt.id, attempt.userId, attempt.edition, JSON.stringify(attempt), attempt.expiresAt),
    );
    await this.db.batch(statements);
  }

  async get(id: string): Promise<AttemptRecord | null> {
    const row = await this.db
      .prepare('SELECT record_json, expires_at FROM attempts WHERE id = ?')
      .bind(id)
      .first<{ record_json: string; expires_at: number }>();
    if (!row) return null;
    const record: unknown = JSON.parse(row.record_json);
    if (!isAttemptRecord(record) || record.id !== id) throw new Error('A stored attempt is invalid.');
    return record.expiresAt > this.now() ? record : null;
  }

  async complete(id: string, completion: AttemptCompletion): Promise<AttemptCompletion> {
    const attempt = await this.get(id);
    if (!attempt) throw new RuleError('This timed attempt expired. Restart to begin a new countdown.', 'attempt_expired');
    const existingRow = await this.db
      .prepare('SELECT completion_json FROM attempt_completions WHERE attempt_id = ? AND solve_id = ?')
      .bind(id, completion.solveId)
      .first<{ completion_json: string }>();
    if (existingRow) {
      const existing: unknown = JSON.parse(existingRow.completion_json);
      if (!isAttemptCompletion(existing)) throw new Error('A saved solve confirmation is invalid.');
      if (existing.movesHash !== completion.movesHash) {
        throw new RuleError('That solve was already recorded with different exchanges.', 'solve_mismatch');
      }
      return existing;
    }
    await this.db
      .prepare('INSERT OR IGNORE INTO attempt_completions (attempt_id, solve_id, completion_json) VALUES (?, ?, ?)')
      .bind(id, completion.solveId, JSON.stringify(completion))
      .run();
    const savedRow = await this.db
      .prepare('SELECT completion_json FROM attempt_completions WHERE attempt_id = ? AND solve_id = ?')
      .bind(id, completion.solveId)
      .first<{ completion_json: string }>();
    if (!savedRow) throw new Error('A saved solve confirmation could not be read back.');
    const saved: unknown = JSON.parse(savedRow.completion_json);
    if (!isAttemptCompletion(saved)) throw new Error('A saved solve confirmation is invalid.');
    if (saved.movesHash !== completion.movesHash) {
      throw new RuleError('That solve was already recorded with different exchanges.', 'solve_mismatch');
    }
    return saved;
  }

  async erase(userId: string): Promise<void> {
    const { results } = await this.db
      .prepare('SELECT id FROM attempts WHERE user_id = ?')
      .bind(userId)
      .all<{ id: string }>();
    const statements = results.map((row) =>
      this.db.prepare('DELETE FROM attempt_completions WHERE attempt_id = ?').bind(row.id),
    );
    statements.push(this.db.prepare('DELETE FROM attempts WHERE user_id = ?').bind(userId));
    await this.db.batch(statements);
  }
}

export class D1GuideStore implements GuideStore {
  private readonly db: D1DatabaseLike;
  constructor(db: D1DatabaseLike) { this.db = db; }

  async seen(userId: string): Promise<GuideTopic[]> {
    const { results } = await this.db
      .prepare('SELECT topic FROM guides WHERE user_id = ?')
      .bind(userId)
      .all<{ topic: string }>();
    const set = new Set<GuideTopic>();
    for (const row of results) {
      if (isGuideTopic(row.topic)) set.add(row.topic);
    }
    return GUIDE_TOPICS.filter((topic) => set.has(topic));
  }

  async markSeen(userId: string, topics: readonly GuideTopic[]): Promise<void> {
    if (!topics.length) return;
    await this.db.batch(topics.map((topic) =>
      this.db.prepare('INSERT OR IGNORE INTO guides (user_id, topic) VALUES (?, ?)').bind(userId, topic),
    ));
  }

  async erase(userId: string): Promise<void> {
    await this.db.prepare('DELETE FROM guides WHERE user_id = ?').bind(userId).run();
  }
}

export class D1PracticeStore implements PracticeStore {
  private readonly db: D1DatabaseLike;
  constructor(db: D1DatabaseLike) { this.db = db; }

  private parse(text: string | null | undefined): PracticeSnapshot {
    if (!text) return emptyPracticeSnapshot();
    const value: unknown = JSON.parse(text);
    if (!isPracticeSnapshot(value)) throw new Error('The saved Practice archive is invalid.');
    normalizePracticeState(getStandalonePracticeCatalog(), value);
    return value;
  }

  async read(userId: string): Promise<PracticeSnapshot> {
    const row = await this.db
      .prepare('SELECT snapshot_json FROM practice_progress WHERE user_id = ?')
      .bind(userId)
      .first<{ snapshot_json: string }>();
    return this.parse(row?.snapshot_json);
  }

  async merge(userId: string, generation: number, state: PracticeState): Promise<PracticeSnapshot> {
    const previous = await this.read(userId);
    const next = mergedPractice(previous, generation, state);
    await this.db
      .prepare('INSERT OR REPLACE INTO practice_progress (user_id, snapshot_json, updated_at) VALUES (?, ?, ?)')
      .bind(userId, JSON.stringify(next), new Date().toISOString())
      .run();
    return next;
  }

  async erase(userId: string): Promise<PracticeSnapshot> {
    const previous = await this.read(userId);
    const next = emptyPracticeSnapshot(previous.generation + 1);
    await this.db
      .prepare('INSERT OR REPLACE INTO practice_progress (user_id, snapshot_json, updated_at) VALUES (?, ?, ?)')
      .bind(userId, JSON.stringify(next), new Date().toISOString())
      .run();
    return next;
  }

  async purge(userId: string): Promise<void> {
    await this.db.prepare('DELETE FROM practice_progress WHERE user_id = ?').bind(userId).run();
  }
}
