import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createCloudApp } from './worker.ts';
import type { D1DatabaseLike, D1PreparedStatementLike, D1ResultLike } from './d1Types.ts';
import { createOAuthTokenVerifier, D1PlayerStore, signSessionToken, validateUsername, verifySessionToken } from './auth.ts';
import type { JwkKey } from './auth.ts';
import { dailyPuzzleForDate } from '../shared/puzzles.ts';
import { COUNTDOWN_MS } from '../shared/timing.ts';

function createSqliteD1(): D1DatabaseLike {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../../migrations/0001_init.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../../migrations/0002_recovery_codes.sql', import.meta.url), 'utf8'));

  const makeStatement = (query: string, params: unknown[] = []): D1PreparedStatementLike => ({
    bind(...values: unknown[]) {
      return makeStatement(query, values);
    },
    async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
      const row = sqlite.prepare(query).get(...(params as never[])) as Record<string, unknown> | undefined;
      if (!row) return null;
      return (column ? row[column] : row) as T;
    },
    async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
      const rows = sqlite.prepare(query).all(...(params as never[])) as T[];
      return { results: rows, success: true };
    },
    async run(): Promise<D1ResultLike> {
      sqlite.prepare(query).run(...(params as never[]));
      return { results: [], success: true };
    },
  });

  return {
    prepare(query: string) { return makeStatement(query); },
    async batch<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]): Promise<D1ResultLike<T>[]> {
      sqlite.exec('BEGIN');
      try {
        const results: D1ResultLike<T>[] = [];
        for (const stmt of statements) results.push((await stmt.run()) as D1ResultLike<T>);
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

test('cloud JWT tokens round-trip, pin algorithm/typ, and reject tampered, wrong-secret, or expired tokens', async () => {
  const secret = 'test-secret-key-for-detour-cloud';
  const now = Date.UTC(2026, 10, 30, 12, 0, 0);
  const token = await signSessionToken('user-123', secret, now);
  assert.equal(await verifySessionToken(token, secret, now + 1000), 'user-123');
  assert.equal(await verifySessionToken(`${token}x`, secret, now + 1000), null);
  assert.equal(await verifySessionToken(token, 'wrong-secret-key-for-detour-cloud', now + 1000), null);
  assert.equal(await verifySessionToken(token, secret, now + 100 * 86_400_000), null);
  assert.equal(await verifySessionToken('not.a.valid!token', secret, now + 1000), null);
  // Misconfigured short secret must throw instead of silently returning null.
  await assert.rejects(() => verifySessionToken(token, 'short', now + 1000), /at least 16/);
  // Header alg pinning: an "alg":"none" header cannot pass even if re-signed.
  const parts = token.split('.');
  const badHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  assert.equal(await verifySessionToken(`${badHeader}.${parts[1]}.${parts[2]}`, secret, now + 1000), null);
});

async function makeSignedRs256Token(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
): Promise<string> {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${h}.${p}`)));
  return `${h}.${p}.${Buffer.from(sig).toString('base64url')}`;
}

test('OAuth JWKS verifier validates RS256 signatures, iss/aud/exp/nbf, and rotates keys on kid miss', async () => {
  const pair1 = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pair2 = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const jwk1 = { ...(await crypto.subtle.exportKey('jwk', pair1.publicKey)), kid: 'k1', use: 'sig', alg: 'RS256' } as JwkKey;
  const jwk2 = { ...(await crypto.subtle.exportKey('jwk', pair2.publicKey)), kid: 'k2', use: 'sig', alg: 'RS256' } as JwkKey;

  let nowMs = Date.UTC(2026, 10, 30, 12, 0, 0);
  let activeKeys: JwkKey[] = [jwk1];
  let fetchCount = 0;

  const verify = createOAuthTokenVerifier({
    googleClientIds: ['g-client-1'],
    appleClientIds: ['a-client-1'],
    now: () => nowMs,
    fetchJwks: async () => {
      fetchCount++;
      return activeKeys;
    },
  });

  const nowSec = Math.floor(nowMs / 1000);
  const good = await makeSignedRs256Token(pair1.privateKey, { alg: 'RS256', kid: 'k1', typ: 'JWT' }, {
    sub: 'g-sub-1', iss: 'https://accounts.google.com', aud: 'g-client-1', iat: nowSec - 10, exp: nowSec + 300, name: 'Ada',
  });
  const id = await verify('google', good);
  assert.deepEqual(id, { provider: 'google', sub: 'g-sub-1', suggestedName: 'Ada' });
  assert.equal(fetchCount, 1);

  // Wrong audience rejected
  const badAud = await makeSignedRs256Token(pair1.privateKey, { alg: 'RS256', kid: 'k1' }, {
    sub: 'g-sub-1', iss: 'https://accounts.google.com', aud: 'other-client', exp: nowSec + 300,
  });
  await assert.rejects(() => verify('google', badAud), /expired or invalid/);

  // Future nbf rejected
  const futureNbf = await makeSignedRs256Token(pair1.privateKey, { alg: 'RS256', kid: 'k1' }, {
    sub: 'g-sub-1', iss: 'https://accounts.google.com', aud: 'g-client-1', nbf: nowSec + 600, exp: nowSec + 900,
  });
  await assert.rejects(() => verify('google', futureNbf), /not valid yet/);

  // Malformed token cleanly rejected as RuleError
  await assert.rejects(() => verify('google', 'not!base64.part.here'), /Invalid sign-in token/);

  // Key rotation: advance past 60s refresh throttle and sign with k2
  nowMs += 90_000;
  activeKeys = [jwk2];
  const rotated = await makeSignedRs256Token(pair2.privateKey, { alg: 'RS256', kid: 'k2' }, {
    sub: 'a-sub-2', iss: 'https://appleid.apple.com', aud: 'a-client-1', exp: nowSec + 600,
  });
  const appleId = await verify('apple', rotated);
  assert.deepEqual(appleId, { provider: 'apple', sub: 'a-sub-2' });
});

test('username validation enforces format, length, and reserved words', () => {
  assert.equal(validateUsername('  Alex_99 '), 'Alex_99');
  assert.throws(() => validateUsername('ab'), /3 to 20/);
  assert.throws(() => validateUsername('_badstart'), /letters, numbers/);
  assert.throws(() => validateUsername('Admin'), /reserved/i);
});

test('cloud worker supports guest sessions, case-insensitive unique names, Google/Apple linking, daily ranking, and full deletion', async () => {
  const db = createSqliteD1();
  let nowMs = Date.UTC(2026, 10, 30, 12, 0, 0);
  const app = createCloudApp(
    { DB: db, JWT_SECRET: 'cloud-secret-key-0123456789', GOOGLE_CLIENT_IDS: 'g-web', APPLE_CLIENT_IDS: 'a-ios' },
    {
      now: () => new Date(nowMs),
      verifyProviderToken: async (provider, idToken) => {
        if (idToken === 'valid-google-alice') return { provider, sub: 'google-sub-alice', suggestedName: 'Alice' };
        if (idToken === 'valid-apple-alice') return { provider, sub: 'apple-sub-alice' };
        throw new Error('bad token');
      },
    },
  );

  // 1. Create two guests
  const g1 = (await (await app.request('/api/auth/guest', { method: 'POST' })).json()) as { token: string; player: { id: string; username: string } };
  const g2 = (await (await app.request('/api/auth/guest', { method: 'POST' })).json()) as { token: string; player: { id: string; username: string } };
  assert.notEqual(g1.player.id, g2.player.id);
  assert.match(g1.player.username, /^Traveler_/);

  // 2. Guest 1 claims unique username "RoadRunner"
  const avail1 = (await (await app.request('/api/auth/username/check?name=RoadRunner')).json()) as { available: boolean };
  assert.equal(avail1.available, true);

  const set1 = await app.request('/api/auth/username', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g1.token}` },
    body: JSON.stringify({ name: 'RoadRunner' }),
  });
  assert.equal(set1.status, 200);

  // 3. Guest 2 tries "roadrunner" (case-insensitive collision -> rejected!)
  const set2 = await app.request('/api/auth/username', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g2.token}` },
    body: JSON.stringify({ name: 'roadrunner' }),
  });
  assert.equal(set2.status, 400);

  // 4. Guest 1 saves a real Daily attempt & score
  const editionId = '2026-11-30';
  const puzzle = dailyPuzzleForDate(new Date(`${editionId}T12:00:00Z`));
  assert.ok(puzzle && puzzle.witness.length > 0);

  const attemptRes = await app.request('/api/attempts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g1.token}` },
    body: JSON.stringify({ edition: editionId }),
  });
  assert.equal(attemptRes.status, 200);
  const attempt = (await attemptRes.json()) as { id: string };
  assert.ok(attempt.id);
  nowMs += COUNTDOWN_MS + 4_500;

  const submitRes = await app.request('/api/repairs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g1.token}` },
    body: JSON.stringify({
      edition: editionId,
      mode: 'daily',
      attemptId: attempt.id,
      solveId: crypto.randomUUID(),
      moves: puzzle.witness,
    }),
  });
  assert.equal(submitRes.status, 200);
  const saved = (await submitRes.json()) as { yourBest: { rank: number } | null; ranking: string };
  assert.equal(saved.yourBest?.rank, 1);
  assert.equal(saved.ranking, 'recorded');

  // 5. Guest 1 links Google -> keeps same player ID, custom name, and Daily score!
  const linkGoogle = await app.request('/api/auth/google', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g1.token}` },
    body: JSON.stringify({ idToken: 'valid-google-alice' }),
  });
  assert.equal(linkGoogle.status, 200);
  const linked = (await linkGoogle.json()) as { token: string; player: { id: string; username: string; providers: { google: boolean; apple: boolean } } };
  assert.equal(linked.player.id, g1.player.id);
  assert.equal(linked.player.username, 'RoadRunner');
  assert.equal(linked.player.providers.google, true);

  // 6. On a brand-new phone (no bearer token), signing in with Google restores the EXACT same account!
  const newPhone = await app.request('/api/auth/google', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: 'valid-google-alice' }),
  });
  const restored = (await newPhone.json()) as { token: string; player: { id: string; username: string }; linkedExisting: boolean };
  assert.equal(restored.player.id, g1.player.id);
  assert.equal(restored.player.username, 'RoadRunner');
  assert.equal(restored.linkedExisting, true);

  // 7. Renaming updates leaderboard display name immediately
  const renameRes = await app.request('/api/auth/username', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restored.token}` },
    body: JSON.stringify({ name: 'DetourPro' }),
  });
  assert.equal(renameRes.status, 200);
  const lb = (await (await app.request(`/api/leaderboard?edition=${editionId}&mode=daily`, {
    headers: { Authorization: `Bearer ${restored.token}` },
  })).json()) as { entries: { name: string }[] };
  assert.equal(lb.entries[0]?.name, 'DetourPro');

  // 8. Full account deletion removes profile, scores, locks, guides, attempts, and practice rows completely
  const del = await app.request('/api/me', {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${restored.token}` },
  });
  assert.equal(del.status, 200);
  const meAfter = (await (await app.request('/api/auth/me', {
    headers: { Authorization: `Bearer ${restored.token}` },
  })).json()) as { player: unknown };
  assert.equal(meAfter.player, null);
  for (const table of ['players', 'recovery_codes', 'scores', 'first_daily_locks', 'attempts', 'guides', 'practice_progress'] as const) {
    const col = table === 'players' ? 'id' : 'user_id';
    const leftover = await db.prepare(`SELECT 1 AS found FROM ${table} WHERE ${col} = ?`).bind(g1.player.id).first<{ found: number }>();
    assert.equal(leftover, null, `Expected zero leftover rows in ${table} after DELETE /api/me`);
  }
});

test('recovery codes restore an existing account on a new device, support single-use burn, and purge on delete', async () => {
  const db = createSqliteD1();
  const app = createCloudApp({ DB: db, JWT_SECRET: 'cloud-secret-key-0123456789' });

  // 1. Player creates account and claims unique name
  const g1 = (await (await app.request('/api/auth/guest', { method: 'POST' })).json()) as { token: string; player: { id: string } };
  const renameRes = await app.request('/api/auth/username', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g1.token}` },
    body: JSON.stringify({ name: 'ImpressedTest' }),
  });
  assert.equal(renameRes.status, 200);

  // 2. Player generates personal backup recovery code
  const codeRes = await app.request('/api/auth/recovery-code', {
    method: 'POST',
    headers: { Authorization: `Bearer ${g1.token}` },
  });
  assert.equal(codeRes.status, 200);
  const { code } = (await codeRes.json()) as { code: string };
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

  // 3. Brand-new phone (no bearer token) redeems code with lowercase/spaces -> restores exact account!
  const recoverRes = await app.request('/api/auth/recover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: code.toLowerCase().replace(/-/g, ' ') }),
  });
  assert.equal(recoverRes.status, 200);
  const recovered = (await recoverRes.json()) as { token: string; player: { id: string; username: string }; burned: boolean };
  assert.equal(recovered.player.id, g1.player.id);
  assert.equal(recovered.player.username, 'ImpressedTest');
  assert.equal(recovered.burned, false);

  // 4. Invalid code cleanly rejected with 400
  const badRes = await app.request('/api/auth/recover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'AAAA-BBBB-CCCC' }),
  });
  assert.equal(badRes.status, 400);

  // 5. Single-use restore code works once, then burns
  const store = new D1PlayerStore(db);
  const oneTime = await store.issueRecoveryCode(g1.player.id, true);
  // Previous code was replaced
  const oldCodeRes = await app.request('/api/auth/recover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(oldCodeRes.status, 400);

  const firstUse = await app.request('/api/auth/recover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: oneTime }),
  });
  assert.equal(firstUse.status, 200);
  assert.equal(((await firstUse.json()) as { burned: boolean }).burned, true);

  const secondUse = await app.request('/api/auth/recover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: oneTime }),
  });
  assert.equal(secondUse.status, 400);
});

test('cloud worker enforces security headers, clean 400/413 body checks, and auth rate limiting', async () => {
  const db = createSqliteD1();
  let nowMs = Date.UTC(2026, 10, 30, 12, 0, 0);
  const app = createCloudApp(
    { DB: db, JWT_SECRET: 'cloud-secret-key-0123456789', ALLOWED_ORIGINS: 'https://one-small-detour.pages.dev' },
    { now: () => new Date(nowMs), authRateLimit: { windowMs: 60_000, maxRequests: 3 } },
  );

  // Security headers + no-store on /api/auth/me
  const meRes = await app.request('/api/auth/me');
  assert.equal(meRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(meRes.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(meRes.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(meRes.headers.get('Cache-Control'), 'no-store');

  // Guest creation + malformed JSON returns 400 (not 500)
  const guest = (await (await app.request('/api/auth/guest', { method: 'POST' })).json()) as { token: string };
  const badJson = await app.request('/api/auth/username', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guest.token}` },
    body: '{bad json',
  });
  assert.equal(badJson.status, 400);

  // Oversized payload returns 413
  const bigBody = JSON.stringify({ name: 'a'.repeat(20_000) });
  const tooBig = await app.request('/api/auth/username', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guest.token}` },
    body: bigBody,
  });
  assert.equal(tooBig.status, 413);

  // Rate limit triggers 429 on 4th request in same window
  const r1 = await app.request('/api/auth/username/check?name=Alpha1');
  const r2 = await app.request('/api/auth/username/check?name=Alpha2');
  const r3 = await app.request('/api/auth/username/check?name=Alpha3');
  const r4 = await app.request('/api/auth/username/check?name=Alpha4');
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 200);
  assert.equal(r4.status, 429);
  assert.ok(Number(r4.headers.get('Retry-After')) >= 1);

  // Window resets cleanly after 60s
  nowMs += 61_000;
  const r5 = await app.request('/api/auth/username/check?name=Alpha5');
  assert.equal(r5.status, 200);
});
