import { RuleError } from '../shared/rules.ts';
import type { D1DatabaseLike } from './d1Types.ts';

export type AuthProvider = 'google' | 'apple';

export interface CloudPlayer {
  id: string;
  username: string;
  isCustomName: boolean;
  providers: { google: boolean; apple: boolean };
}

export interface ProviderIdentity {
  provider: AuthProvider;
  sub: string;
  suggestedName?: string;
}

export type ProviderTokenVerifier = (provider: AuthProvider, idToken: string) => Promise<ProviderIdentity>;

interface PlayerRow {
  id: string;
  username: string;
  username_lower: string;
  is_custom_name: number;
  google_sub: string | null;
  apple_sub: string | null;
}

const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,19}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const RECOVERY_CLEAN_PATTERN = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{12}$/;
const RESERVED_NAMES = new Set(['admin', 'moderator', 'mod', 'system', 'support', 'official', 'detour', 'guest']);
const SESSION_TTL_MS = 90 * 86_400_000;
const CLOCK_SKEW_MS = 60_000;
const MAX_SESSION_TOKEN_LEN = 4096;
const MAX_ID_TOKEN_LEN = 16_384;
const JWKS_TTL_MS = 6 * 3_600_000;
const JWKS_MIN_REFRESH_MS = 60_000;

export function normalizeUsername(raw: string): string {
  return raw.trim();
}

export function validateUsername(raw: string): string {
  if (raw.length > 64) {
    throw new RuleError('Names must be 3 to 20 characters.', 'username_length');
  }
  const name = normalizeUsername(raw);
  if (name.length < 3 || name.length > 20) {
    throw new RuleError('Names must be 3 to 20 characters.', 'username_length');
  }
  if (!USERNAME_PATTERN.test(name)) {
    throw new RuleError('Use letters, numbers, _ or -, starting with a letter or number.', 'username_format');
  }
  if (RESERVED_NAMES.has(name.toLowerCase())) {
    throw new RuleError('That name is reserved. Please pick another.', 'username_reserved');
  }
  return name;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(text: string): Uint8Array {
  if (!text || !BASE64URL_PATTERN.test(text)) {
    throw new SyntaxError('Invalid base64url segment.');
  }
  const padded = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unique/i.test(message);
}

function isMalformedTokenError(error: unknown): boolean {
  return error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError ||
    (error instanceof Error && error.name === 'InvalidCharacterError');
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  if (secret.length < 16) throw new Error('JWT_SECRET must be at least 16 characters.');
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

export async function signSessionToken(userId: string, secret: string, now = Date.now()): Promise<string> {
  const header = toBase64Url(new TextEncoder().encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify({
    sub: userId,
    iat: Math.floor(now / 1000),
    exp: Math.floor((now + SESSION_TTL_MS) / 1000),
  })));
  const body = `${header}.${payload}`;
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret), new TextEncoder().encode(body)));
  return `${body}.${toBase64Url(sig)}`;
}

export async function verifySessionToken(token: string, secret: string, now = Date.now()): Promise<string | null> {
  // Validate server secret before parsing untrusted token so misconfiguration fails loudly.
  const key = await hmacKey(secret);
  if (token.length === 0 || token.length > MAX_SESSION_TOKEN_LEN) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts;
  if (!header || !payload || !signature) return null;
  try {
    const parsedHeader = JSON.parse(new TextDecoder().decode(fromBase64Url(header))) as { alg?: unknown; typ?: unknown };
    if (parsedHeader.alg !== 'HS256' || parsedHeader.typ !== 'JWT') return null;
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      fromBase64Url(signature) as BufferSource,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    if (!valid) return null;
    const claims = JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as {
      sub?: unknown;
      exp?: unknown;
      nbf?: unknown;
      iat?: unknown;
    };
    if (typeof claims.sub !== 'string' || !claims.sub) return null;
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now) return null;
    if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf) || claims.nbf * 1000 > now + CLOCK_SKEW_MS)) {
      return null;
    }
    if (claims.iat !== undefined && (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat) || claims.iat * 1000 > now + CLOCK_SKEW_MS)) {
      return null;
    }
    return claims.sub;
  } catch (error) {
    if (isMalformedTokenError(error)) return null;
    throw error;
  }
}

export interface JwkKey {
  kid?: string;
  kty?: string;
  n?: string;
  e?: string;
  alg?: string;
  use?: string;
}

const jwksCache = new Map<string, { keys: JwkKey[]; fetchedAt: number }>();

async function defaultFetchJwks(url: string): Promise<JwkKey[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error('Could not reach sign-in key server.');
    const data = (await response.json()) as { keys?: unknown };
    if (!Array.isArray(data.keys)) throw new Error('Invalid JWKS response.');
    return data.keys as JwkKey[];
  } finally {
    clearTimeout(timeout);
  }
}

function findRsaKey(keys: readonly JwkKey[], kid: string): JwkKey | undefined {
  return keys.find((entry) =>
    entry.kid === kid &&
    entry.kty === 'RSA' &&
    (!entry.use || entry.use === 'sig') &&
    (!entry.alg || entry.alg === 'RS256') &&
    typeof entry.n === 'string' &&
    typeof entry.e === 'string',
  );
}

export function createOAuthTokenVerifier(config: {
  googleClientIds?: readonly string[];
  appleClientIds?: readonly string[];
  now?: () => number;
  fetchJwks?: (url: string) => Promise<JwkKey[]>;
}): ProviderTokenVerifier {
  const clock = config.now ?? Date.now;
  const loadJwks = config.fetchJwks ?? defaultFetchJwks;
  const cache = config.fetchJwks ? new Map<string, { keys: JwkKey[]; fetchedAt: number }>() : jwksCache;

  const resolveKey = async (url: string, kid: string): Promise<JwkKey | undefined> => {
    const now = clock();
    const cached = cache.get(url);
    if (cached && now - cached.fetchedAt < JWKS_TTL_MS) {
      const hit = findRsaKey(cached.keys, kid);
      if (hit) return hit;
      // Avoid cache-busting DoS if we already refreshed within the last minute.
      if (now - cached.fetchedAt < JWKS_MIN_REFRESH_MS) return undefined;
    }
    const freshKeys = await loadJwks(url);
    cache.set(url, { keys: freshKeys, fetchedAt: clock() });
    return findRsaKey(freshKeys, kid);
  };

  return async (provider, idToken) => {
    if (idToken.length === 0 || idToken.length > MAX_ID_TOKEN_LEN) {
      throw new RuleError('Invalid sign-in token.', 'auth_invalid_token');
    }
    const parts = idToken.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      throw new RuleError('Invalid sign-in token.', 'auth_invalid_token');
    }
    let header: { kid?: unknown; alg?: unknown; typ?: unknown };
    let claims: {
      sub?: unknown;
      iss?: unknown;
      aud?: unknown;
      exp?: unknown;
      nbf?: unknown;
      iat?: unknown;
      name?: unknown;
    };
    let signatureBytes: Uint8Array;
    try {
      header = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[0]))) as typeof header;
      claims = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1]))) as typeof claims;
      signatureBytes = fromBase64Url(parts[2]);
    } catch (error) {
      if (isMalformedTokenError(error)) {
        throw new RuleError('Invalid sign-in token.', 'auth_invalid_token');
      }
      throw error;
    }
    const expectedIssuers = provider === 'google'
      ? ['https://accounts.google.com', 'accounts.google.com']
      : ['https://appleid.apple.com'];
    const allowedAudiences = provider === 'google' ? config.googleClientIds : config.appleClientIds;
    if (!allowedAudiences?.length) {
      throw new RuleError(`${provider === 'google' ? 'Google' : 'Apple'} sign-in is not configured on this server yet.`, 'auth_provider_unconfigured');
    }
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid ||
        (header.typ !== undefined && header.typ !== 'JWT')) {
      throw new RuleError('Unsupported sign-in token algorithm.', 'auth_invalid_token');
    }
    const now = clock();
    if (typeof claims.sub !== 'string' || !claims.sub ||
        typeof claims.iss !== 'string' || !expectedIssuers.includes(claims.iss) ||
        typeof claims.aud !== 'string' || !allowedAudiences.includes(claims.aud) ||
        typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now) {
      throw new RuleError('Sign-in token expired or invalid.', 'auth_invalid_token');
    }
    if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf) || claims.nbf * 1000 > now + CLOCK_SKEW_MS)) {
      throw new RuleError('Sign-in token is not valid yet.', 'auth_invalid_token');
    }
    if (claims.iat !== undefined && (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat) || claims.iat * 1000 > now + CLOCK_SKEW_MS)) {
      throw new RuleError('Sign-in token issue time is invalid.', 'auth_invalid_token');
    }
    const jwksUrl = provider === 'google'
      ? 'https://www.googleapis.com/oauth2/v3/certs'
      : 'https://appleid.apple.com/auth/keys';
    const jwk = await resolveKey(jwksUrl, header.kid);
    if (!jwk || !jwk.n || !jwk.e) throw new RuleError('Sign-in key could not be verified.', 'auth_invalid_token');
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const verified = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      signatureBytes as BufferSource,
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    if (!verified) throw new RuleError('Sign-in token signature failed.', 'auth_invalid_token');
    return {
      provider,
      sub: claims.sub,
      ...(typeof claims.name === 'string' && claims.name.trim() ? { suggestedName: claims.name.trim() } : {}),
    };
  };
}

function toCloudPlayer(row: PlayerRow): CloudPlayer {
  return {
    id: row.id,
    username: row.username,
    isCustomName: row.is_custom_name === 1,
    providers: {
      google: Boolean(row.google_sub),
      apple: Boolean(row.apple_sub),
    },
  };
}

function generateGuestUsername(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const tag = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 6).toUpperCase();
  return `Traveler_${tag}`;
}

export function generateRecoveryCode(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let raw = '';
  for (const byte of bytes) {
    // 256 is an exact multiple of 32 (RECOVERY_ALPHABET.length), so zero modulo bias.
    raw += RECOVERY_ALPHABET[byte & 31] ?? 'A';
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

export function normalizeRecoveryCode(input: string): string {
  const cleaned = input.replace(/[\s-]+/g, '').toUpperCase();
  if (!RECOVERY_CLEAN_PATTERN.test(cleaned)) {
    throw new RuleError('Enter a valid 12-character recovery code (e.g. ABCD-EFGH-2345).', 'recovery_invalid');
  }
  return cleaned;
}

export async function hashRecoveryCode(normalizedCode: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalizedCode)));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class D1PlayerStore {
  private readonly db: D1DatabaseLike;
  constructor(db: D1DatabaseLike) { this.db = db; }

  async getById(id: string): Promise<CloudPlayer | null> {
    const row = await this.db
      .prepare('SELECT id, username, username_lower, is_custom_name, google_sub, apple_sub FROM players WHERE id = ?')
      .bind(id)
      .first<PlayerRow>();
    return row ? toCloudPlayer(row) : null;
  }

  async createGuest(): Promise<CloudPlayer> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    for (let attempt = 0; attempt < 6; attempt++) {
      const username = generateGuestUsername();
      try {
        await this.db
          .prepare('INSERT INTO players (id, username, username_lower, is_custom_name, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)')
          .bind(id, username, username.toLowerCase(), now, now)
          .run();
        return { id, username, isCustomName: false, providers: { google: false, apple: false } };
      } catch (error) {
        if (!isUniqueConstraintError(error)) throw error;
      }
    }
    throw new Error('Could not allocate a unique traveler name.');
  }

  async isUsernameAvailable(raw: string, excludeUserId?: string): Promise<{ valid: boolean; available: boolean; reason?: string }> {
    let name: string;
    try {
      name = validateUsername(raw);
    } catch (error) {
      return { valid: false, available: false, reason: error instanceof Error ? error.message : 'Invalid name.' };
    }
    const row = await this.db
      .prepare('SELECT id FROM players WHERE username_lower = ?')
      .bind(name.toLowerCase())
      .first<{ id: string }>();
    if (row && row.id !== excludeUserId) {
      return { valid: true, available: false, reason: 'That name is already taken.' };
    }
    return { valid: true, available: true };
  }

  async setUsername(userId: string, raw: string): Promise<CloudPlayer> {
    const name = validateUsername(raw);
    const existing = await this.db
      .prepare('SELECT id FROM players WHERE username_lower = ?')
      .bind(name.toLowerCase())
      .first<{ id: string }>();
    if (existing && existing.id !== userId) {
      throw new RuleError('That name is already taken. Try another one.', 'username_taken');
    }
    const now = new Date().toISOString();
    try {
      await this.db
        .prepare('UPDATE players SET username = ?, username_lower = ?, is_custom_name = 1, updated_at = ? WHERE id = ?')
        .bind(name, name.toLowerCase(), now, userId)
        .run();
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new RuleError('That name is already taken. Try another one.', 'username_taken');
      }
      throw error;
    }
    const updated = await this.getById(userId);
    if (!updated) throw new RuleError('Account not found.', 'auth_not_found');
    return updated;
  }

  private async findByProviderSub(provider: AuthProvider, sub: string): Promise<PlayerRow | null> {
    const query = provider === 'google'
      ? 'SELECT id, username, username_lower, is_custom_name, google_sub, apple_sub FROM players WHERE google_sub = ?'
      : 'SELECT id, username, username_lower, is_custom_name, google_sub, apple_sub FROM players WHERE apple_sub = ?';
    return this.db.prepare(query).bind(sub).first<PlayerRow>();
  }

  private async attachProviderSub(provider: AuthProvider, sub: string, now: string, userId: string): Promise<void> {
    const query = provider === 'google'
      ? 'UPDATE players SET google_sub = ?, updated_at = ? WHERE id = ?'
      : 'UPDATE players SET apple_sub = ?, updated_at = ? WHERE id = ?';
    await this.db.prepare(query).bind(sub, now, userId).run();
  }

  async linkOrSignInProvider(
    currentUserId: string | null,
    identity: ProviderIdentity,
  ): Promise<{ player: CloudPlayer; linkedExisting: boolean }> {
    const existingBySub = await this.findByProviderSub(identity.provider, identity.sub);
    if (existingBySub) {
      return { player: toCloudPlayer(existingBySub), linkedExisting: true };
    }
    const now = new Date().toISOString();
    if (currentUserId) {
      const current = await this.getById(currentUserId);
      if (current && !current.providers[identity.provider]) {
        try {
          await this.attachProviderSub(identity.provider, identity.sub, now, currentUserId);
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            const raced = await this.findByProviderSub(identity.provider, identity.sub);
            if (raced) return { player: toCloudPlayer(raced), linkedExisting: true };
          }
          throw error;
        }
        const updated = await this.getById(currentUserId);
        if (updated) return { player: updated, linkedExisting: false };
      }
    }
    const fresh = await this.createGuest();
    try {
      await this.attachProviderSub(identity.provider, identity.sub, now, fresh.id);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        await this.erase(fresh.id);
        const raced = await this.findByProviderSub(identity.provider, identity.sub);
        if (raced) return { player: toCloudPlayer(raced), linkedExisting: true };
      }
      throw error;
    }
    const updated = await this.getById(fresh.id);
    if (!updated) throw new Error('Account creation failed.');
    return { player: updated, linkedExisting: false };
  }

  async issueRecoveryCode(userId: string, singleUse = false): Promise<string> {
    const existing = await this.getById(userId);
    if (!existing) throw new RuleError('Account not found.', 'auth_not_found');
    const now = new Date().toISOString();
    for (let attempt = 0; attempt < 4; attempt++) {
      const code = generateRecoveryCode();
      const codeHash = await hashRecoveryCode(normalizeRecoveryCode(code));
      try {
        await this.db
          .prepare('INSERT OR REPLACE INTO recovery_codes (user_id, code_hash, single_use, created_at) VALUES (?, ?, ?, ?)')
          .bind(userId, codeHash, singleUse ? 1 : 0, now)
          .run();
        return code;
      } catch (error) {
        if (!isUniqueConstraintError(error)) throw error;
      }
    }
    throw new Error('Could not generate a unique recovery code.');
  }

  async redeemRecoveryCode(rawCode: string): Promise<{ player: CloudPlayer; burned: boolean }> {
    const normalized = normalizeRecoveryCode(rawCode);
    const codeHash = await hashRecoveryCode(normalized);
    const row = await this.db
      .prepare('SELECT user_id, single_use FROM recovery_codes WHERE code_hash = ?')
      .bind(codeHash)
      .first<{ user_id: string; single_use: number }>();
    if (!row) {
      throw new RuleError('That recovery code is invalid or has already been used.', 'recovery_invalid');
    }
    const player = await this.getById(row.user_id);
    if (!player) {
      await this.db.prepare('DELETE FROM recovery_codes WHERE code_hash = ?').bind(codeHash).run();
      throw new RuleError('That account no longer exists.', 'recovery_invalid');
    }
    const burned = row.single_use === 1;
    if (burned) {
      await this.db.prepare('DELETE FROM recovery_codes WHERE code_hash = ?').bind(codeHash).run();
    }
    return { player, burned };
  }

  async erase(userId: string): Promise<void> {
    await this.db.batch([
      this.db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').bind(userId),
      this.db.prepare('DELETE FROM players WHERE id = ?').bind(userId),
    ]);
  }
}
