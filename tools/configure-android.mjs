import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function tryGenerateScaledIcons(iconPath, targetResDir) {
  const pyScript = `
import os, sys
from PIL import Image

src = Image.open(sys.argv[1]).convert('RGBA')
res_dir = sys.argv[2]
specs = [
    ('mipmap-mdpi', 48, 108),
    ('mipmap-hdpi', 72, 162),
    ('mipmap-xhdpi', 96, 216),
    ('mipmap-xxhdpi', 144, 324),
    ('mipmap-xxxhdpi', 192, 432),
]
for density, legacy_px, fg_px in specs:
    d = os.path.join(res_dir, density)
    os.makedirs(d, exist_ok=True)
    legacy = src.resize((legacy_px, legacy_px), Image.Resampling.LANCZOS)
    legacy.save(os.path.join(d, 'ic_launcher.png'), format='PNG', optimize=True)
    legacy.save(os.path.join(d, 'ic_launcher_round.png'), format='PNG', optimize=True)
    # Place icon centered within the 66% adaptive safe zone on a transparent canvas.
    inner_px = round(fg_px * 0.66)
    canvas = Image.new('RGBA', (fg_px, fg_px), (0, 0, 0, 0))
    inner = src.resize((inner_px, inner_px), Image.Resampling.LANCZOS)
    offset = (fg_px - inner_px) // 2
    canvas.paste(inner, (offset, offset), inner)
    canvas.save(os.path.join(d, 'ic_launcher_foreground.png'), format='PNG', optimize=True)
`;
  for (const bin of ['python3', 'python']) {
    try {
      execFileSync(bin, ['-c', pyScript, iconPath, targetResDir], { stdio: 'pipe' });
      return true;
    } catch {
      // Try next Python binary or fall back to direct copy below.
    }
  }
  return false;
}

// 1. Apply app icon across mipmap densities (properly scaled when Pillow is available) + adaptive icon XML.
if (existsSync(sourceIcon)) {
  const scaled = tryGenerateScaledIcons(sourceIcon, resDir);
  if (!scaled) {
    const densities = ['mipmap-mdpi', 'mipmap-hdpi', 'mipmap-xhdpi', 'mipmap-xxhdpi', 'mipmap-xxxhdpi'];
    for (const density of densities) {
      const dir = join(resDir, density);
      mkdirSync(dir, { recursive: true });
      copyFileSync(sourceIcon, join(dir, 'ic_launcher.png'));
      copyFileSync(sourceIcon, join(dir, 'ic_launcher_round.png'));
      copyFileSync(sourceIcon, join(dir, 'ic_launcher_foreground.png'));
    }
  }
  const valuesDir = join(resDir, 'values');
  mkdirSync(valuesDir, { recursive: true });
  writeFileSync(
    join(valuesDir, 'ic_launcher_background.xml'),
    `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#F5F2E9</color>\n</resources>\n`,
    'utf8',
  );
  const anydpiDir = join(resDir, 'mipmap-anydpi-v26');
  mkdirSync(anydpiDir, { recursive: true });
  const adaptiveXml = `<?xml version="1.0" encoding="utf-8"?>\n<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n    <background android:drawable="@color/ic_launcher_background"/>\n    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>\n</adaptive-icon>\n`;
  writeFileSync(join(anydpiDir, 'ic_launcher.xml'), adaptiveXml, 'utf8');
  writeFileSync(join(anydpiDir, 'ic_launcher_round.xml'), adaptiveXml, 'utf8');
  // Remove Capacitor's stock vector foreground/background drawables so adaptive icons use ours.
  rmSync(join(resDir, 'drawable-anydpi-v24', 'ic_launcher_foreground.xml'), { force: true });
  rmSync(join(resDir, 'drawable', 'ic_launcher_background.xml'), { force: true });
}

// 2. Enforce HTTPS-only network traffic and enable haptic vibration in AndroidManifest.xml.
if (existsSync(manifestPath)) {
  let manifest = readFileSync(manifestPath, 'utf8');
  if (manifest.includes('android:usesCleartextTraffic=')) {
    manifest = manifest.replace(/android:usesCleartextTraffic="(?:true|false)"/g, 'android:usesCleartextTraffic="false"');
  } else {
    manifest = manifest.replace(/<application\b/, '<application\n        android:usesCleartextTraffic="false"');
  }
  if (!manifest.includes('android.permission.VIBRATE')) {
    manifest = manifest.replace(
      /<application\b/,
      '<uses-permission android:name="android.permission.VIBRATE" />\n\n    <application',
    );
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
                enableV1Signing true
                enableV2Signing true
                enableV3Signing true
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
