import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const androidDir = process.env['DETOUR_ANDROID_DIR'] ? resolve(process.env['DETOUR_ANDROID_DIR']) : join(root, 'android');
const appDir = join(androidDir, 'app');
const resDir = join(appDir, 'src', 'main', 'res');
const manifestPath = join(appDir, 'src', 'main', 'AndroidManifest.xml');
const buildGradlePath = join(appDir, 'build.gradle');
const sourceIcon = join(root, 'public', 'icon-512.png');

if (!existsSync(appDir)) {
  throw new Error('Android project folder not found. Run "npx cap add android" first.');
}

// 1. Apply app icon across mipmap densities so installed APKs use the game icon.
if (existsSync(sourceIcon)) {
  const densities = ['mipmap-mdpi', 'mipmap-hdpi', 'mipmap-xhdpi', 'mipmap-xxhdpi', 'mipmap-xxxhdpi'];
  for (const density of densities) {
    const dir = join(resDir, density);
    mkdirSync(dir, { recursive: true });
    copyFileSync(sourceIcon, join(dir, 'ic_launcher.png'));
    copyFileSync(sourceIcon, join(dir, 'ic_launcher_round.png'));
    copyFileSync(sourceIcon, join(dir, 'ic_launcher_foreground.png'));
  }
}

// 2. Enforce HTTPS-only network traffic in AndroidManifest.xml.
if (existsSync(manifestPath)) {
  let manifest = readFileSync(manifestPath, 'utf8');
  if (manifest.includes('android:usesCleartextTraffic=')) {
    manifest = manifest.replace(/android:usesCleartextTraffic="(?:true|false)"/g, 'android:usesCleartextTraffic="false"');
  } else {
    manifest = manifest.replace(/<application\b/, '<application\n        android:usesCleartextTraffic="false"');
  }
  writeFileSync(manifestPath, manifest, 'utf8');
}

// 3. Configure versionName, versionCode, and optional release signing via env vars.
if (existsSync(buildGradlePath)) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const rawVersion = (process.env['APK_VERSION_NAME']?.trim() || (typeof pkg.version === 'string' ? pkg.version : '1.0.0')).replace(/^v/i, '');
  if (!/^[0-9A-Za-z._-]+$/.test(rawVersion)) {
    throw new Error(`Invalid APK_VERSION_NAME: ${rawVersion}`);
  }
  const rawCode = Number(process.env['APK_VERSION_CODE']?.trim() || '1');
  if (!Number.isInteger(rawCode) || rawCode < 1 || rawCode > 2_100_000_000) {
    throw new Error(`Invalid APK_VERSION_CODE: ${String(process.env['APK_VERSION_CODE'])}`);
  }

  let gradle = readFileSync(buildGradlePath, 'utf8');
  gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${rawCode}`);
  gradle = gradle.replace(/versionName\s+"[^"]+"/, `versionName "${rawVersion}"`);

  if (!gradle.includes('DETOUR_RELEASE_SIGNING')) {
    const signingBlock = `    // DETOUR_RELEASE_SIGNING
    signingConfigs {
        release {
            if (System.getenv("ANDROID_KEYSTORE_PATH")) {
                storeFile file(System.getenv("ANDROID_KEYSTORE_PATH"))
                storePassword System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias System.getenv("ANDROID_KEY_ALIAS")
                keyPassword System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }
`;
    // Inject signingConfig into buildTypes.release first, before adding signingConfigs.release above it.
    const buildTypesRelease = /(buildTypes\s*\{[\s\S]*?release\s*\{)/;
    if (!buildTypesRelease.test(gradle)) {
      throw new Error('Could not locate buildTypes.release block in android/app/build.gradle.');
    }
    gradle = gradle.replace(
      buildTypesRelease,
      `$1\n            if (System.getenv("ANDROID_KEYSTORE_PATH")) {\n                signingConfig signingConfigs.release\n            }`,
    );
    gradle = gradle.replace(/buildTypes\s*\{/, `${signingBlock}\n    buildTypes {`);
  }
  writeFileSync(buildGradlePath, gradle, 'utf8');
}

console.log('Configured Android project for One Small Detour APK build.');
