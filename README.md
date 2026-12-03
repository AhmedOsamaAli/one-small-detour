# One Small Detour

![One Small Detour — Don't move the traveler. Move a little piece of the world.](docs/screenshots/01-cover.png)

**Don't move the traveler. Move a little piece of the world.**

A cozy miniature-landscape puzzle game built with React, Three.js, and TypeScript. Exchange matching patches of terrain, connect the homes in order (`A → B → C ...`), and watch the courier follow the road you built.

[Play on Reddit](https://www.reddit.com/r/small_detour_dev/comments/1y6qwml/one_small_detour_a_little_change_a_different_way/) ·
[Download Android APK (Free)](https://github.com/AhmedOsamaAli/one-small-detour/releases/latest/download/one-small-detour-android.apk) ·
[Architecture](ARCHITECTURE.md) ·
[Privacy](PRIVACY.md)

| Gameplay | Terrain & Bridges | Daily & Views |
|---|---|---|
| ![Gameplay](docs/screenshots/02-gameplay.png) | ![Terrain](docs/screenshots/03-terrain.png) | ![Views](docs/screenshots/06-your-view.png) |

## Highlights

- **Shared Daily challenge:** A deterministic, date-seeded island resets at `00:00 UTC` for everyone, with Home displaying the countdown in your local timezone.
- **Real Daily challenge curve:** Solver-certified, open-landscape reasoning Daily puzzles span **4 to 7 minimum exchanges** across all 4 patch families (pairs, strips, squares, and Ls) and 7 biomes — with tight road inventory, proved preparation moves, non-greedy planning, and zero boulder-corridor maps.
- **Fair first-finish ranking:** A signed-in player's first completed Daily result is ranked by fewest exchanges, then server-measured solve time. Replays are unranked and deleting a record never grants a second ranked attempt on the same edition.
- **1,000-stop Practice campaign:** 50 islands (20 stops each) introducing four patch-frame families — pairs, 3-cell strips, 2×2 squares, and 4-cell L-shapes — all offline solver-certified. Finish an island's stops and earn **40 of 60 stars** to unlock the next island.
- **Comfort & accessibility:** Switch between 3D miniature and Flat 2D views, Light and Dark modes, bundled nature soundscape, reduced-motion mode, and full keyboard navigation on phone, tablet, and desktop.
- **Reddit + Standalone Mobile:** Runs natively on Reddit via **Devvit Web + Redis** and also builds as an offline-capable **Mobile PWA & Android APK** with an optional **Cloudflare Worker + D1** backend for global rankings, unique player names, and Google/Apple account sync.

## How to play

1. Read the displayed home order: **A, then B, then C**, and so on.
2. Pick an allowed patch frame. Select one whole patch, then a matching, non-overlapping patch — they exchange immediately.
3. Roads, grass, trees, water, bridges, and scenery move with their patch. **Homes and boulders stay fixed.** Terrain never rotates.
4. Build one continuous orthogonal road through every home in order without revisiting a square. Grass and water cannot carry the courier.
5. Bridges connect along their planks in both directions (**ends connect; sides do not**). A bridge end can connect directly to a home.
6. The courier waits until the complete road works, then travels every stop in order.

There is no Undo in Daily or Practice — every completed exchange counts. Tap the selected starting square again (or press `Escape`) to cancel a selection before exchanging.

## Run locally

Requires **Node.js 22.18+** and npm.

### Reddit Devvit local rehearsal

```bash
npm ci
npm run dev
```

Open `http://127.0.0.1:5173/`. Uses the same shared game rules and API with loopback-only local adapters (stored under gitignored `.local/`).

### Standalone Mobile PWA preview (with in-memory D1 cloud API)

```bash
npm run dev:mobile
```

Open `http://127.0.0.1:5190/`.

## Build & verify

```bash
npm run check          # TypeScript checks (server, client, tools) + 267 unit tests + Devvit build
npm run build:mobile   # Standalone mobile PWA bundle -> dist/mobile/
npm run verify:daily   # Certifies 365 consecutive Daily editions
npm run verify:practice # Replays and regrades all 1,000 Practice boards & 1,448 archives
```

Or run the full release verification gate:

```bash
npm run check:release
```

## Android APK & optional Cloudflare cloud backend

- **Android APK (free, automated):** Every `v*` tag or manual run of [`.github/workflows/android-apk.yml`](.github/workflows/android-apk.yml) builds `one-small-detour-android.apk` with Capacitor and attaches it to GitHub Releases. The APK works offline out of the box (all 1,000 Practice stops + Daily puzzles saved locally on the device).
- **Live mobile rankings & cross-device sync (optional):** Deploy the included Cloudflare Worker + D1 backend (`src/cloud/`, `migrations/0001_init.sql`, `wrangler.toml`) on Cloudflare's free tier:
  1. Create a D1 database (`npx wrangler d1 create one-small-detour-db`) and put its `database_id` in `wrangler.toml` (or in the `D1_DATABASE_ID` GitHub Actions variable).
  2. Apply migrations (`npx wrangler d1 migrations apply one-small-detour-db --remote`), set `JWT_SECRET` (`npx wrangler secret put JWT_SECRET`), and deploy (`npx wrangler deploy`) — or run the manual [`.github/workflows/deploy-cloud.yml`](.github/workflows/deploy-cloud.yml) workflow.
  3. Set `VITE_API_BASE` to your Worker URL and re-run **Build Android APK** to connect the APK to live global Daily rankings, unique player names, and cloud progress sync.

## Repository map

| Path | Purpose |
|---|---|
| [`src/client/`](src/client/) | React UI, guided walkthrough, 3D miniature & Flat 2D views, audio, PWA & account dialog |
| [`src/shared/`](src/shared/) | Pure rules engine, ordered-route solver, Daily generator, Practice catalog, timing & progression |
| [`src/server/`](src/server/) | Authoritative game API, Devvit Reddit identity, Redis leaderboards, timers, reminders & sync |
| [`src/cloud/`](src/cloud/) | Standalone Cloudflare Worker + D1 SQLite API (JWT sessions, unique usernames, Google/Apple JWKS auth) |
| [`src/local/`](src/local/) | Loopback-only local development adapters |
| [`migrations/`](migrations/) | Cloudflare D1 SQLite schema migrations |
| [`public/`](public/) | PWA manifest, service worker (`sw.js`), and app icon |
| [`tools/`](tools/) | Offline Practice generators, exact solver audits, art builders, and Android APK config script |
| [`.github/workflows/`](.github/workflows/) | Automated Android APK build/release and optional Cloudflare Worker deployment |
| [`docs/screenshots/`](docs/screenshots/) | Public showcase screenshots |

## License

Original code is released under the [MIT License](LICENSE).
The Devvit starter template retains its BSD-3-Clause notice, bundled fonts use SIL OFL, and source materials from Poly Haven use CC0. See [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) for full attributions.
