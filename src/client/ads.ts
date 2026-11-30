export type RewardPlacement = 'practice_hint' | 'unlock_island';

export interface RewardedAdResult {
  rewarded: boolean;
  reason?: string;
}

interface CapacitorAdMobPlugin {
  prepareRewardVideoAd(options: { adId: string; isTesting?: boolean }): Promise<unknown>;
  showRewardVideoAd(): Promise<{ type?: string; amount?: number } | null>;
}

interface GlobalWithCapacitor {
  Capacitor?: {
    isNativePlatform?: () => boolean;
    Plugins?: { AdMob?: CapacitorAdMobPlugin };
  };
}

export interface AdsConfig {
  enabled: boolean;
  rewardedAdUnitId: string;
  testing: boolean;
}

export function readAdsConfig(): AdsConfig {
  const env = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env ?? {};
  return {
    enabled: env['VITE_ADS_ENABLED'] === 'true',
    rewardedAdUnitId: env['VITE_ADMOB_REWARDED_ID'] ?? '',
    testing: env['VITE_ADMOB_TESTING'] === 'true',
  };
}

/**
 * Rewarded-only ad adapter.
 * Zero banners, zero forced interstitials, and zero runtime overhead when disabled.
 */
export function createRewardedAds(config: AdsConfig = readAdsConfig(), host: GlobalWithCapacitor = globalThis as GlobalWithCapacitor) {
  const plugin = (): CapacitorAdMobPlugin | null => host.Capacitor?.Plugins?.AdMob ?? null;
  const adId = config.rewardedAdUnitId.trim();
  let inFlight = false;

  return {
    isEnabled(): boolean {
      return config.enabled;
    },
    isAvailable(): boolean {
      if (!config.enabled) return false;
      const adMob = plugin();
      return Boolean(adMob && adId);
    },
    async showRewarded(placement: RewardPlacement): Promise<RewardedAdResult> {
      if (!config.enabled) return { rewarded: false, reason: 'Rewards are turned off in this build.' };
      if (inFlight) return { rewarded: false, reason: 'A reward video is already opening.' };
      const adMob = plugin();
      if (!adMob || !adId) {
        return { rewarded: false, reason: `Rewarded video (${placement}) is available in the mobile app once AdMob is configured.` };
      }
      inFlight = true;
      try {
        await adMob.prepareRewardVideoAd({ adId, isTesting: config.testing });
        const reward = await adMob.showRewardVideoAd();
        return reward && (reward.amount === undefined || reward.amount > 0)
          ? { rewarded: true }
          : { rewarded: false, reason: 'Video closed before the reward completed.' };
      } catch (error) {
        console.warn('Rewarded ad could not play:', error);
        return { rewarded: false, reason: 'No reward video is ready right now. Try again in a moment.' };
      } finally {
        inFlight = false;
      }
    },
  };
}

export const rewardedAds = createRewardedAds();
