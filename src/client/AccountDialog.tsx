import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Icon, Modal } from './components.tsx';
import {
  checkUsernameAvailability,
  claimUniqueUsername,
  requestAppleSignIn,
  requestGoogleSignIn,
} from './cloudAuth.ts';
import type { CloudAccount } from './cloudAuth.ts';

interface AccountDialogProps {
  account: CloudAccount | null;
  availableProviders?: { google: boolean; apple: boolean };
  welcomeMode?: boolean;
  soundControl: ReactNode;
  onRetryConnect?: () => Promise<CloudAccount | null>;
  onUpdated: (account: CloudAccount, restored: boolean) => void;
  onErase: () => void;
  onClose: () => void;
}

export function AccountDialog({
  account,
  availableProviders = { google: false, apple: false },
  welcomeMode = false,
  soundControl,
  onRetryConnect,
  onUpdated,
  onErase,
  onClose,
}: AccountDialogProps) {
  const [name, setName] = useState(account?.isCustomName ? account.username : '');
  const [availability, setAvailability] = useState<{ state: 'idle' | 'checking' | 'ok' | 'taken' | 'error'; message: string }>({
    state: 'idle', message: '',
  });
  const [saving, setSaving] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [authBusy, setAuthBusy] = useState<'google' | 'apple' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const googleClientReady = Boolean(typeof import.meta.env !== 'undefined' && import.meta.env['VITE_GOOGLE_CLIENT_ID']);
  const appleClientReady = Boolean(typeof import.meta.env !== 'undefined' && import.meta.env['VITE_APPLE_CLIENT_ID']);
  const showGoogle = availableProviders.google && googleClientReady;
  const showApple = availableProviders.apple && appleClientReady;

  useEffect(() => {
    if (account?.isCustomName) {
      setName((current) => current || account.username);
    }
  }, [account?.isCustomName, account?.username]);

  useEffect(() => {
    const trimmed = name.trim();
    if (!trimmed || trimmed === account?.username) {
      setAvailability({ state: 'idle', message: '' });
      return;
    }
    let cancelled = false;
    setAvailability({ state: 'checking', message: 'Checking name...' });
    const timer = window.setTimeout(() => {
      void checkUsernameAvailability(trimmed).then((result) => {
        if (cancelled) return;
        if (result.valid && result.available) {
          setAvailability({ state: 'ok', message: 'Name is available.' });
        } else {
          setAvailability({ state: 'taken', message: result.reason ?? 'That name is already taken.' });
        }
      }).catch((err: unknown) => {
        if (cancelled) return;
        console.warn('Username availability check failed:', err);
        setAvailability({ state: 'error', message: 'Could not check availability right now.' });
      });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [name, account?.username]);

  const submitName = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    setStatus(null);
    setSaving(true);
    try {
      const updated = await claimUniqueUsername(name);
      onUpdated(updated, false);
      setStatus(`Saved as ${updated.username}. Your Daily rank uses this unique name.`);
      if (welcomeMode) onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save player name.');
    } finally {
      setSaving(false);
    }
  };

  const handleRetryConnect = async (): Promise<void> => {
    if (!onRetryConnect) return;
    setError(null);
    setConnecting(true);
    try {
      const connected = await onRetryConnect();
      if (!connected) setError('Still offline. Check your internet connection and try again.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reach the game server.');
    } finally {
      setConnecting(false);
    }
  };

  const handleOAuth = async (provider: 'google' | 'apple'): Promise<void> => {
    setError(null);
    setStatus(null);
    setAuthBusy(provider);
    try {
      const result = provider === 'google' ? await requestGoogleSignIn() : await requestAppleSignIn();
      onUpdated(result.player, result.linkedExisting);
      setName(result.player.isCustomName ? result.player.username : '');
      setStatus(result.linkedExisting
        ? `Welcome back, ${result.player.username}! Your saved progress is restored.`
        : `Linked with ${provider === 'google' ? 'Google' : 'Apple'}. Your progress is backed up.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in could not complete.');
    } finally {
      setAuthBusy(null);
    }
  };

  return <Modal
    title={welcomeMode ? 'Pick your player name.' : 'Player profile.'}
    kind="guide"
    className="account-dialog"
    eyebrow={welcomeMode ? 'WELCOME TO ONE SMALL DETOUR' : 'UNIQUE NAME & SYNC'}
    emblem={<Icon name="trophy" size={24}/>}
    headerControl={soundControl}
    closeIcon="close"
    onClose={onClose}>
    <div className="account-section">
      <div className="account-current">
        <span>Current name</span>
        <strong data-testid="account-current-name">{account?.username ?? 'Offline guest'}</strong>
      </div>
      {!account && onRetryConnect && (
        <div className="account-offline-row">
          <p className="account-sync-copy">Connect to the internet to claim a unique leaderboard name and sync Daily rankings.</p>
          <button type="button" className="secondary-button" disabled={connecting} onClick={() => void handleRetryConnect()}>
            {connecting ? 'Connecting...' : 'Retry connection'}
          </button>
        </div>
      )}
      <form className="account-name-form" onSubmit={(e) => void submitName(e)}>
        <label htmlFor="unique-player-name">Choose your unique leaderboard name</label>
        <div className="account-name-row">
          <input id="unique-player-name" type="text" value={name} maxLength={20} autoComplete="nickname"
            placeholder="e.g. RoadRunner" onChange={(e) => setName(e.target.value)}
            disabled={saving || !account} data-testid="username-input"/>
          <button type="submit" className="primary-button"
            disabled={saving || !account || name.trim().length < 3 || availability.state === 'taken'}
            data-testid="save-username-button">
            {saving ? 'Saving...' : 'Save name'}
          </button>
        </div>
        {availability.state !== 'idle' && (
          <small className={`account-availability is-${availability.state}`} role="status">{availability.message}</small>
        )}
        <small className="account-hint">3–20 characters (letters, numbers, _ or -). Every player name is globally unique.</small>
      </form>
    </div>

    {(showGoogle || showApple) && (
      <div className="account-section">
        <h3>Sync across phones</h3>
        <p className="account-sync-copy">Link an account to keep your unique name, Daily ranks, and 1,000 Practice stops on any device.</p>
        <div className="account-oauth-buttons">
          {showGoogle && (
            <button type="button" className="secondary-button account-oauth-btn" data-testid="signin-google"
              disabled={authBusy !== null || account?.providers.google}
              onClick={() => void handleOAuth('google')}>
              {account?.providers.google ? <><Icon name="check" size={16}/>Linked with Google</> :
                authBusy === 'google' ? 'Connecting Google...' : 'Continue with Google'}
            </button>
          )}
          {showApple && (
            <button type="button" className="secondary-button account-oauth-btn" data-testid="signin-apple"
              disabled={authBusy !== null || account?.providers.apple}
              onClick={() => void handleOAuth('apple')}>
              {account?.providers.apple ? <><Icon name="check" size={16}/>Linked with Apple</> :
                authBusy === 'apple' ? 'Connecting Apple...' : 'Continue with Apple'}
            </button>
          )}
        </div>
      </div>
    )}

    {status && <p className="account-feedback is-ok" role="status">{status}</p>}
    {error && <p className="inline-error" role="alert">{error}</p>}

    <div className="account-footer">
      {!welcomeMode && account ? (
        <button type="button" className="text-button data-management-link" onClick={onErase}>Delete account &amp; data</button>
      ) : (
        <span className="account-hint">You can change your name anytime from Profile.</span>
      )}
      <button type="button" className="secondary-button" onClick={onClose}>
        {welcomeMode ? 'Skip for now' : 'Done'}
      </button>
    </div>
  </Modal>;
}
