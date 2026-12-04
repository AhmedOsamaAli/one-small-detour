import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { findStandalonePracticePuzzle, getStandalonePracticeCatalog } from '../shared/puzzles.ts';
import { RuleError } from '../shared/rules.ts';
import { isRecord } from '../shared/validation.ts';
import { createGameApi } from '../server/service.ts';
import type { D1DatabaseLike } from './d1Types.ts';
import { D1AttemptStore, D1GuideStore, D1PracticeStore, D1ScoreStore } from './d1Stores.ts';
import { createOAuthTokenVerifier, D1PlayerStore, signSessionToken, verifySessionToken } from './auth.ts';
import type { AuthProvider, ProviderTokenVerifier } from './auth.ts';

export interface CloudEnv {
  DB: D1DatabaseLike;
  JWT_SECRET: string;
  COMMUNITY_NAME?: string;
  ALLOWED_ORIGINS?: string;
  ALLOW_LOCALHOST_CORS?: string;
  GOOGLE_CLIENT_IDS?: string;
  APPLE_CLIENT_IDS?: string;
}

export interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
}

export interface CloudAppOptions {
  now?: () => Date;
  verifyProviderToken?: ProviderTokenVerifier;
  authRateLimit?: RateLimitConfig;
}

const MAX_API_BODY_BYTES = 64 * 1024;
const MAX_AUTH_BODY_BYTES = 16 * 1024;
const DEFAULT_AUTH_RATE_LIMIT: RateLimitConfig = { windowMs: 60_000, maxRequests: 30 };
const MAX_RATE_BUCKETS = 2_000;

function bearerToken(request: Request): string | null {
  const header = request.headers.get('Authorization');
  if (!header?.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token || null;
}

function parseList(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

function clientIp(request: Request): string {
  const cfIp = request.headers.get('CF-Connecting-IP')?.trim();
  if (cfIp) return cfIp;
  const forwarded = request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim();
  return forwarded || 'local';
}

function createRateLimiter(config: RateLimitConfig, clock: () => number) {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return (key: string): { allowed: boolean; retryAfterSec: number } => {
    const now = clock();
    const existing = buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      if (buckets.size >= MAX_RATE_BUCKETS) {
        for (const [entryKey, entry] of buckets) {
          if (entry.resetAt <= now) buckets.delete(entryKey);
        }
        if (buckets.size >= MAX_RATE_BUCKETS) {
          const oldest = buckets.keys().next().value;
          if (oldest !== undefined) buckets.delete(oldest);
        }
      }
      buckets.set(key, { count: 1, resetAt: now + config.windowMs });
      return { allowed: true, retryAfterSec: 0 };
    }
    if (existing.count >= config.maxRequests) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) };
    }
    existing.count += 1;
    return { allowed: true, retryAfterSec: 0 };
  };
}

class PayloadTooLargeError extends Error {
  constructor() { super('Request payload is too large.'); }
}

async function readJsonBody(request: Request, maxBytes: number): Promise<unknown> {
  const contentLength = request.headers.get('Content-Length');
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) throw new PayloadTooLargeError();
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw new PayloadTooLargeError();
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) throw new RuleError('The request body could not be read as JSON.', 'invalid_json');
    throw error;
  }
}

export function createCloudApp(env: CloudEnv, options: CloudAppOptions = {}): Hono {
  if (!env.JWT_SECRET || env.JWT_SECRET.length < 16) {
    throw new Error('Cloud worker requires JWT_SECRET of at least 16 characters.');
  }
  const app = new Hono();
  const clockMs = () => (options.now ? options.now().getTime() : Date.now());
  const players = new D1PlayerStore(env.DB);
  const scores = new D1ScoreStore(env.DB);
  const attempts = new D1AttemptStore(env.DB, clockMs);
  const guides = new D1GuideStore(env.DB);
  const practice = new D1PracticeStore(env.DB);
  const verifyProvider = options.verifyProviderToken ?? createOAuthTokenVerifier({
    googleClientIds: parseList(env.GOOGLE_CLIENT_IDS),
    appleClientIds: parseList(env.APPLE_CLIENT_IDS),
    now: clockMs,
  });
  const allowedOrigins = new Set([
    'capacitor://localhost',
    'ionic://localhost',
    'http://localhost',
    'https://localhost',
    ...parseList(env.ALLOWED_ORIGINS),
  ]);
  const allowLocalhostCors = env.ALLOW_LOCALHOST_CORS !== 'false';
  const checkAuthRate = createRateLimiter(options.authRateLimit ?? DEFAULT_AUTH_RATE_LIMIT, clockMs);

  app.onError((error, c) => {
    if (error instanceof PayloadTooLargeError) {
      return c.json({ error: error.message, code: 'payload_too_large' }, 413);
    }
    if (error instanceof RuleError) return c.json({ error: error.message, code: error.code }, 400);
    console.error('Detour cloud API error:', error);
    return c.json({ error: 'The server ran into a temporary issue. Please try again.' }, 500);
  });

  app.use('/api/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.req.method !== 'OPTIONS') {
      const limit = c.req.path.startsWith('/api/auth/') ? MAX_AUTH_BODY_BYTES : MAX_API_BODY_BYTES;
      const contentLength = c.req.header('Content-Length');
      if (contentLength !== undefined) {
        const declared = Number(contentLength);
        if (Number.isFinite(declared) && declared > limit) {
          return c.json({ error: 'Request payload is too large.', code: 'payload_too_large' }, 413);
        }
      }
    }
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Frame-Options', 'DENY');
    c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    if (!c.res.headers.has('Cache-Control')) {
      c.header('Cache-Control', 'no-store');
    }
  });

  app.use('/api/auth/*', async (c, next) => {
    if (c.req.method === 'OPTIONS') { await next(); return; }
    const rate = checkAuthRate(`${clientIp(c.req.raw)}:${c.req.path}`);
    if (!rate.allowed) {
      c.header('Retry-After', String(rate.retryAfterSec));
      return c.json({ error: 'Too many account requests. Please wait a moment and try again.', code: 'rate_limited' }, 429);
    }
    await next();
  });

  app.use('/api/*', cors({
    origin: (origin) => {
      if (!origin) return '';
      if (allowedOrigins.has(origin)) return origin;
      if (allowLocalhostCors && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return origin;
      return '';
    },
    allowHeaders: ['Content-Type', 'Authorization'],
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    maxAge: 600,
  }));

  const resolvePlayer = async (request: Request) => {
    const token = bearerToken(request);
    if (!token) return null;
    const userId = await verifySessionToken(token, env.JWT_SECRET, clockMs());
    if (!userId) return null;
    return players.getById(userId);
  };

  app.get('/api/health', (c) => c.json({ ok: true, service: 'one-small-detour-cloud' }));

  app.post('/api/auth/guest', async (c) => {
    const existing = await resolvePlayer(c.req.raw);
    const player = existing ?? await players.createGuest();
    const token = await signSessionToken(player.id, env.JWT_SECRET, clockMs());
    return c.json({ token, player });
  });

  app.get('/api/auth/me', async (c) => {
    const player = await resolvePlayer(c.req.raw);
    return c.json({
      player,
      providers: {
        google: parseList(env.GOOGLE_CLIENT_IDS).length > 0,
        apple: parseList(env.APPLE_CLIENT_IDS).length > 0,
      },
    });
  });

  app.get('/api/auth/username/check', async (c) => {
    const raw = c.req.query('name') ?? '';
    const current = await resolvePlayer(c.req.raw);
    const result = await players.isUsernameAvailable(raw, current?.id);
    return c.json(result);
  });

  app.post('/api/auth/username', async (c) => {
    const current = await resolvePlayer(c.req.raw);
    if (!current) return c.json({ error: 'Sign in first to set a player name.', code: 'auth_required' }, 401);
    const body = await readJsonBody(c.req.raw, MAX_AUTH_BODY_BYTES);
    if (!isRecord(body) || typeof body['name'] !== 'string') {
      return c.json({ error: 'Provide a player name.', code: 'username_required' }, 400);
    }
    const updated = await players.setUsername(current.id, body['name']);
    await scores.updatePlayerName(updated.id, updated.username);
    return c.json({ player: updated });
  });

  app.post('/api/auth/recovery-code', async (c) => {
    const current = await resolvePlayer(c.req.raw);
    if (!current) return c.json({ error: 'Sign in first to create a recovery code.', code: 'auth_required' }, 401);
    const code = await players.issueRecoveryCode(current.id, false);
    return c.json({ code });
  });

  app.post('/api/auth/recover', async (c) => {
    const body = await readJsonBody(c.req.raw, MAX_AUTH_BODY_BYTES);
    if (!isRecord(body) || typeof body['code'] !== 'string' || !body['code'].trim()) {
      return c.json({ error: 'Enter your 12-character recovery code.', code: 'recovery_invalid' }, 400);
    }
    const { player, burned } = await players.redeemRecoveryCode(body['code']);
    const token = await signSessionToken(player.id, env.JWT_SECRET, clockMs());
    return c.json({ token, player, burned });
  });

  const handleOAuth = (provider: AuthProvider) => async (c: { req: { raw: Request }; json: (data: unknown, status?: number) => Response }) => {
    const body = await readJsonBody(c.req.raw, MAX_AUTH_BODY_BYTES);
    if (!isRecord(body) || typeof body['idToken'] !== 'string' || !body['idToken'].trim()) {
      return c.json({ error: 'Missing sign-in token.', code: 'auth_invalid_token' }, 400);
    }
    try {
      const identity = await verifyProvider(provider, body['idToken'].trim());
      const current = await resolvePlayer(c.req.raw);
      const { player, linkedExisting } = await players.linkOrSignInProvider(current?.id ?? null, identity);
      const token = await signSessionToken(player.id, env.JWT_SECRET, clockMs());
      return c.json({ token, player, linkedExisting });
    } catch (error) {
      if (error instanceof RuleError) return c.json({ error: error.message, code: error.code }, 400);
      console.error(`${provider} sign-in failed:`, error);
      return c.json({ error: 'Sign-in could not be verified. Please try again.', code: 'auth_failed' }, 401);
    }
  };

  app.post('/api/auth/google', (c) => handleOAuth('google')(c as never));
  app.post('/api/auth/apple', (c) => handleOAuth('apple')(c as never));

  const gameApi = createGameApi({
    store: scores,
    attempts,
    guides,
    practice,
    source: 'local',
    community: () => env.COMMUNITY_NAME ?? 'One Small Detour',
    catalog: () => getStandalonePracticeCatalog(),
    findPlace: (id) => findStandalonePracticePuzzle(id),
    ...(options.now ? { now: options.now } : {}),
    player: async (request) => {
      const account = await resolvePlayer(request);
      return account ? { id: account.id, name: account.username } : null;
    },
  });

  app.delete('/api/me', async (c) => {
    const account = await resolvePlayer(c.req.raw);
    const response = await gameApi.fetch(c.req.raw);
    if (response.ok && account) {
      await scores.purge(account.id);
      await practice.purge(account.id);
      await players.erase(account.id);
    }
    return response;
  });

  app.route('/', gameApi);
  return app;
}

export default {
  fetch(request: Request, env: CloudEnv): Promise<Response> | Response {
    return createCloudApp(env).fetch(request);
  },
};
