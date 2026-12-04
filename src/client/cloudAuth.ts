import { isRecord } from '../shared/validation.ts';

export interface CloudAccount {
  id: string;
  username: string;
  isCustomName: boolean;
  providers: { google: boolean; apple: boolean };
}

export interface CloudAuthState {
  player: CloudAccount | null;
  availableProviders: { google: boolean; apple: boolean };
}

export const STANDALONE_APP = typeof import.meta.env !== 'undefined' && import.meta.env.VITE_STANDALONE === 'true';
const TOKEN_KEY = 'detour:cloud-token:1';
const AUTH_TIMEOUT_MS = 10_000;

export function apiBaseUrl(): string {
  const base = (typeof import.meta.env !== 'undefined' ? (import.meta.env['VITE_API_BASE'] as string | undefined) : undefined) ?? '';
  return base.replace(/\/+$/, '');
}

export function isNativeApp(host: { Capacitor?: { isNativePlatform?: () => boolean } } = globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }): boolean {
  return Boolean(host.Capacitor?.isNativePlatform?.());
}

export function resolveApkDownloadUrl(raw: string | undefined, native = isNativeApp()): string | null {
  if (native || !raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

export function apkDownloadUrl(): string | null {
  const raw = typeof import.meta.env !== 'undefined' ? (import.meta.env['VITE_APK_DOWNLOAD_URL'] as string | undefined) : undefined;
  return resolveApkDownloadUrl(raw);
}

export function getCloudToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch (error) {
    console.warn('Cloud token could not be read from storage:', error);
    return null;
  }
}

export function setCloudToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch (error) {
    console.warn('Cloud token could not be saved to storage:', error);
  }
}

function isProviderFlags(value: unknown): value is { google: boolean; apple: boolean } {
  return isRecord(value) && typeof value['google'] === 'boolean' && typeof value['apple'] === 'boolean';
}

function isCloudAccount(value: unknown): value is CloudAccount {
  return isRecord(value) && typeof value['id'] === 'string' && typeof value['username'] === 'string' &&
    typeof value['isCustomName'] === 'boolean' && isProviderFlags(value['providers']);
}

async function authFetch<T>(path: string, guard: (value: unknown) => value is T, init: RequestInit = {}): Promise<T> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), AUTH_TIMEOUT_MS);
  try {
    const headers = new Headers(init.headers);
    headers.set('Content-Type', 'application/json');
    const token = getCloudToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const response = await fetch(`${apiBaseUrl()}${path}`, { ...init, headers, signal: controller.signal });
    let data: unknown;
    try {
      data = await response.json();
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(response.ok
          ? 'The account server returned an unreadable response.'
          : `Account request failed (${response.status}).`);
      }
      throw error;
    }
    if (!response.ok) {
      const message = isRecord(data) && typeof data['error'] === 'string' ? data['error'] : 'Account request failed.';
      throw new Error(message);
    }
    if (!guard(data)) throw new Error('The account server returned an unexpected response.');
    return data;
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error('Account request timed out. Please try again.');
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}

function isGuestResponse(value: unknown): value is { token: string; player: CloudAccount } {
  return isRecord(value) && typeof value['token'] === 'string' && value['token'].length > 0 && isCloudAccount(value['player']);
}

function isMeResponse(value: unknown): value is { player: CloudAccount | null; providers: { google: boolean; apple: boolean } } {
  return isRecord(value) && (value['player'] === null || isCloudAccount(value['player'])) && isProviderFlags(value['providers']);
}

let pendingSession: Promise<CloudAuthState | null> | null = null;

export async function ensureCloudSession(): Promise<CloudAuthState | null> {
  if (!STANDALONE_APP) return null;
  if (pendingSession) return pendingSession;
  pendingSession = (async () => {
    try {
      const existing = getCloudToken();
      if (!existing) {
        const created = await authFetch('/api/auth/guest', isGuestResponse, { method: 'POST' });
        setCloudToken(created.token);
      }
      const me = await authFetch('/api/auth/me', isMeResponse);
      if (!me.player) {
        setCloudToken(null);
        const recreated = await authFetch('/api/auth/guest', isGuestResponse, { method: 'POST' });
        setCloudToken(recreated.token);
        return { player: recreated.player, availableProviders: me.providers };
      }
      return { player: me.player, availableProviders: me.providers };
    } catch (error) {
      console.warn('Cloud session unavailable; running offline:', error);
      return null;
    } finally {
      pendingSession = null;
    }
  })();
  return pendingSession;
}

function isAvailabilityResponse(value: unknown): value is { valid: boolean; available: boolean; reason?: string } {
  return isRecord(value) && typeof value['valid'] === 'boolean' && typeof value['available'] === 'boolean' &&
    (value['reason'] === undefined || typeof value['reason'] === 'string');
}

export async function checkUsernameAvailability(name: string): Promise<{ valid: boolean; available: boolean; reason?: string }> {
  return authFetch(`/api/auth/username/check?name=${encodeURIComponent(name)}`, isAvailabilityResponse);
}

export async function claimUniqueUsername(name: string): Promise<CloudAccount> {
  const res = await authFetch(
    '/api/auth/username',
    (value): value is { player: CloudAccount } => isRecord(value) && isCloudAccount(value['player']),
    { method: 'POST', body: JSON.stringify({ name }) },
  );
  return res.player;
}

export async function createRecoveryCode(): Promise<string> {
  const res = await authFetch(
    '/api/auth/recovery-code',
    (value): value is { code: string } => isRecord(value) && typeof value['code'] === 'string' && value['code'].length >= 12,
    { method: 'POST' },
  );
  return res.code;
}

export async function recoverAccountWithCode(code: string): Promise<{ player: CloudAccount; burned: boolean }> {
  const res = await authFetch(
    '/api/auth/recover',
    (value): value is { token: string; player: CloudAccount; burned: boolean } =>
      isRecord(value) && typeof value['token'] === 'string' && value['token'].length > 0 &&
      isCloudAccount(value['player']) && typeof value['burned'] === 'boolean',
    { method: 'POST', body: JSON.stringify({ code }) },
  );
  setCloudToken(res.token);
  return { player: res.player, burned: res.burned };
}

export async function exchangeProviderIdToken(provider: 'google' | 'apple', idToken: string): Promise<{ player: CloudAccount; linkedExisting: boolean }> {
  const res = await authFetch(
    `/api/auth/${provider}`,
    (value): value is { token: string; player: CloudAccount; linkedExisting: boolean } =>
      isRecord(value) && typeof value['token'] === 'string' && value['token'].length > 0 &&
      isCloudAccount(value['player']) && typeof value['linkedExisting'] === 'boolean',
    { method: 'POST', body: JSON.stringify({ idToken }) },
  );
  setCloudToken(res.token);
  return { player: res.player, linkedExisting: res.linkedExisting };
}

interface GoogleIdentityGlobal {
  google?: {
    accounts?: {
      id?: {
        initialize(config: {
          client_id: string;
          callback: (res: { credential?: string }) => void;
          ux_mode?: 'popup' | 'redirect';
        }): void;
        renderButton(parent: HTMLElement, options: {
          type?: 'standard' | 'icon';
          theme?: 'outline' | 'filled_blue' | 'filled_black';
          size?: 'large' | 'medium' | 'small';
          text?: 'signin_with' | 'signup_with' | 'continue_with' | 'signin';
          shape?: 'rectangular' | 'pill' | 'circle' | 'square';
          width?: number;
        }): void;
        prompt(cb?: (notification: { isNotDisplayed?: () => boolean; isSkippedMoment?: () => boolean }) => void): void;
      };
    };
  };
  AppleID?: {
    auth?: {
      init(config: { clientId: string; scope: string; redirectURI: string; usePopup: boolean }): void;
      signIn(): Promise<{ authorization?: { id_token?: string } }>;
    };
  };
}

const scriptPromises = new Map<string, Promise<void>>();

function loadScriptOnce(src: string): Promise<void> {
  const existing = scriptPromises.get(src);
  if (existing) return existing;
  const promise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.referrerPolicy = 'no-referrer';
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      scriptPromises.delete(src);
      reject(new Error('Could not load sign-in provider script.'));
    };
    document.head.appendChild(script);
  });
  scriptPromises.set(src, promise);
  return promise;
}

export async function mountGoogleSignInButton(
  container: HTMLElement,
  onCredential: (idToken: string) => void,
): Promise<boolean> {
  const clientId = (typeof import.meta.env !== 'undefined' ? (import.meta.env['VITE_GOOGLE_CLIENT_ID'] as string | undefined) : undefined) ?? '';
  if (!clientId) return false;
  await loadScriptOnce('https://accounts.google.com/gsi/client');
  const g = (window as unknown as GoogleIdentityGlobal).google?.accounts?.id;
  if (!g) return false;
  g.initialize({
    client_id: clientId,
    ux_mode: 'popup',
    callback: (res) => {
      if (res.credential) onCredential(res.credential);
    },
  });
  container.replaceChildren();
  const width = Math.max(200, Math.min(360, Math.floor(container.clientWidth || 260)));
  g.renderButton(container, {
    type: 'standard',
    theme: 'outline',
    size: 'large',
    text: 'continue_with',
    shape: 'pill',
    width,
  });
  return true;
}

export async function requestGoogleSignIn(): Promise<{ player: CloudAccount; linkedExisting: boolean }> {
  const clientId = (typeof import.meta.env !== 'undefined' ? (import.meta.env['VITE_GOOGLE_CLIENT_ID'] as string | undefined) : undefined) ?? '';
  if (!clientId) {
    throw new Error('Google sign-in needs VITE_GOOGLE_CLIENT_ID configured for this app build.');
  }
  await loadScriptOnce('https://accounts.google.com/gsi/client');
  const g = (window as unknown as GoogleIdentityGlobal).google?.accounts?.id;
  if (!g) throw new Error('Google sign-in is unavailable in this browser.');
  const credential = await new Promise<string>((resolve, reject) => {
    let settled = false;
    g.initialize({
      client_id: clientId,
      callback: (res) => {
        if (settled) return;
        settled = true;
        if (res.credential) resolve(res.credential);
        else reject(new Error('Google sign-in did not return a credential.'));
      },
    });
    g.prompt((notification) => {
      if (!settled && (notification.isNotDisplayed?.() || notification.isSkippedMoment?.())) {
        settled = true;
        reject(new Error('Google sign-in popup was dismissed or blocked.'));
      }
    });
  });
  return exchangeProviderIdToken('google', credential);
}

export async function requestAppleSignIn(): Promise<{ player: CloudAccount; linkedExisting: boolean }> {
  const clientId = (typeof import.meta.env !== 'undefined' ? (import.meta.env['VITE_APPLE_CLIENT_ID'] as string | undefined) : undefined) ?? '';
  if (!clientId) {
    throw new Error('Apple sign-in needs VITE_APPLE_CLIENT_ID configured for this app build.');
  }
  await loadScriptOnce('https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js');
  const apple = (window as unknown as GoogleIdentityGlobal).AppleID?.auth;
  if (!apple) throw new Error('Apple sign-in is unavailable in this browser.');
  apple.init({
    clientId,
    scope: 'name',
    redirectURI: window.location.origin,
    usePopup: true,
  });
  const response = await apple.signIn();
  const idToken = response.authorization?.id_token;
  if (!idToken) throw new Error('Apple sign-in did not return an identity token.');
  return exchangeProviderIdToken('apple', idToken);
}
