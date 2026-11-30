import assert from 'node:assert/strict';
import test from 'node:test';
import { createRewardedAds } from './ads.ts';
import { isNativeApp, resolveApkDownloadUrl } from './cloudAuth.ts';

test('rewarded ads stay disabled and unavailable by default without banners or forced ads', async () => {
  const ads = createRewardedAds({ enabled: false, rewardedAdUnitId: '', testing: true }, {});
  assert.equal(ads.isEnabled(), false);
  assert.equal(ads.isAvailable(), false);
  const res = await ads.showRewarded('practice_hint');
  assert.equal(res.rewarded, false);
});

test('rewarded ads grant rewards cleanly when native Capacitor AdMob plugin completes', async () => {
  let preparedWith = '';
  const ads = createRewardedAds(
    { enabled: true, rewardedAdUnitId: 'ca-app-pub-test/123', testing: true },
    {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          AdMob: {
            async prepareRewardVideoAd(options) { preparedWith = options.adId; },
            async showRewardVideoAd() { return { type: 'hint', amount: 1 }; },
          },
        },
      },
    },
  );
  assert.equal(ads.isEnabled(), true);
  assert.equal(ads.isAvailable(), true);
  const res = await ads.showRewarded('practice_hint');
  assert.equal(preparedWith, 'ca-app-pub-test/123');
  assert.equal(res.rewarded, true);
});

test('APK download link accepts only HTTPS URLs and hides inside native Android app', () => {
  const valid = 'https://github.com/AhmedOsamaAli/one-small-detour/releases/latest/download/one-small-detour-android.apk';
  assert.equal(resolveApkDownloadUrl(valid, false), valid);
  assert.equal(resolveApkDownloadUrl(valid, true), null);
  assert.equal(resolveApkDownloadUrl('http://insecure.example.com/app.apk', false), null);
  assert.equal(resolveApkDownloadUrl('https://user:pass@example.com/app.apk', false), null);
  assert.equal(resolveApkDownloadUrl('javascript:alert(1)', false), null);
  assert.equal(resolveApkDownloadUrl('', false), null);
  assert.equal(isNativeApp({}), false);
  assert.equal(isNativeApp({ Capacitor: { isNativePlatform: () => true } }), true);
});
