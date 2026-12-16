import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end smoke suite for the Katzu V2 episode.
 *
 * These tests are the only place the app is exercised as a *browser* rather than
 * as modules: real routing, real Dexie writes, real canvas/rAF, real Web Audio.
 * They cover the five screens of the daily loop — Journey Home → Story Setup →
 * Guided Practice → Live Interaction → Debrief — with the backend and the
 * microphone mocked, so a green run means the screens work, not that the network
 * happened to be up.
 *
 * `reuseExistingServer` is deliberate: the managed preview (port 3000) is the
 * server under test, so Playwright never spawns a competing dev server. Start it
 * first with `npm run dev`, or, to exercise the production bundle, with
 * `npm run build && npx vite preview --port 3000 --strictPort` (same port, so the rest of
 * this config is unchanged).
 */
// `E2E_TARGET=preview` runs the suite against the production bundle in `dist/` instead of the
// dev server. The build must carry the harness's placeholder worker origin: the suite mocks
// off-origin requests only and leaves localhost to the server under test, so a bundle built
// with an empty `VITE_WORKER_URL` calls the preview server itself and every turn 404s
// (measured: 27/37 that way, 37/37 with the origin set). `webServer.env` supplies it to the
// build subprocess, so no shell prefix and no platform-specific syntax is needed.
const targetPreview = process.env.E2E_TARGET === 'preview';
// `E2E_TARGET=production` points the suite at the live site and starts NO
// webServer — the read-only smoke in `e2e/productionSmoke.spec.ts` is the one
// that runs there (the rest need the mocked backend and the local server).
// The host is overridable so a smoke can be pointed at any deployment.
const targetProduction = process.env.E2E_TARGET === 'production';
const PRODUCTION_URL = process.env.E2E_PRODUCTION_URL || 'https://katzu-webapp-v3.pages.dev';

export default defineConfig({
  testDir: './e2e',
  // The performance probe reports numbers rather than asserting them, so it is
  // run on purpose from e2e/perf/playwright.perf.config.ts — never as part of
  // the suite, where a machine-dependent number would become a flaky gate.
  // Three kinds of spec are excluded, for three different reasons. `**/perf/**` reports
  // numbers instead of asserting them, so it belongs to a human run. The
  // play-readiness spec cannot run HERE at all: this configuration blocks service
  // workers on purpose (see `use.serviceWorkers`), so the page never gets a
  // controller and the offline assertion it exists to make cannot pass. It runs
  // under e2e/playReadiness.playwright.config.ts, which flips exactly that one
  // setting back.
  //
  // `**/shots/**Shots.spec.ts` and `mascotSheet.spec.ts` are *evidence* rigs, not
  // assertions: their product is a PNG on disk, and their product path is a
  // tracked file under `docs/agent/` or `docs/marketing/`. Running them inside the
  // gate rewrote those tracked images with renders of the tree under test on every
  // `npx playwright test` — measured 2026-10-15: 12 `*-before.png` files differed
  // from HEAD after an ordinary suite run, which is exactly the corruption the
  // journey-polish session once had to repair by re-shooting from an old commit.
  // Each rig has its own config and its own documented command; they are run on
  // purpose, like the perf probe. The layout PROBE stays here — it asserts a
  // contract rather than writing evidence.
  testIgnore: [
    '**/perf/**',
    '**/playReadiness.spec.ts',
    '**/shots/**Shots.spec.ts',
    '**/shots/mascotSheet.spec.ts',
  ],
  timeout: 90_000,
  // Slow CI machines can take more than 15s to paint the first screen after a
  // reload; a longer expect window removes those load flakes without weakening
  // any assertion.
  expect: { timeout: 30_000 },
  // One worker: every spec drives the same shared local database through the same
  // preview server, and the episode is a sequence, not a set of independent units.
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  use: {
    baseURL: targetProduction ? PRODUCTION_URL : 'http://localhost:3000',
    // The suite's reference UI language is Arabic; the app now follows the
    // device language when the browser reports one, so a headless runner with an
    // en-US locale would boot English and fail every Arabic locator. Pin the
    // browser locale to Arabic here; i18nLanguage.spec.ts overrides it per test.
    locale: 'ar-EG',
    trace: 'retain-on-failure',
    // The built app registers a Workbox service worker, which then serves requests that
    // `page.route()` mocks never reach — measured: the same 37 tests scored 26/37 against
    // `vite preview` and 37/37 against the dev server. Blocking service workers makes the
    // production bundle the configuration under test; the offline shell is covered by the
    // PWA unit tests in `tests/pwaOffline.test.ts`, not here.
    serviceWorkers: 'block',
    // A fake capture device gives the orb a real (silent) MediaStream, so the
    // analyser path is genuinely exercised instead of stubbed.
    launchOptions: {
      args: [
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        // This sandbox runs as root, and Chromium's GPU process refuses to start
        // under a sandbox it cannot use — which costs WebGL, and therefore costs
        // the orb its real body. Measured: without this, `getContext('webgl2')`
        // returns null and the orb silently takes its 2D fallback.
        '--no-sandbox',
        '--disable-gpu-sandbox',
        // Software WebGL (SwiftShader), so the orb's GL body is the one under test.
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        // A headless machine has no output device, and a context that cannot
        // resume is exactly the case the orb's bounded resume exists for.
        '--autoplay-policy=no-user-gesture-required',
        '--mute-audio',
      ],
    },
    permissions: ['microphone'],
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: targetProduction
    ? undefined
    : {
        command: targetPreview
          ? 'npm run build && npx vite preview --port 3000 --strictPort'
          : 'npm run dev',
        url: 'http://localhost:3000',
        // Never reuse a server for the preview run: a stray dev server would silently turn the
        // "production bundle" run back into a dev run.
        reuseExistingServer: !targetPreview,
        timeout: 120_000,
        // The harness mocks every off-origin request, but the app refuses to send
        // one at all when no worker origin is configured (WORKER_URL_MISSING fails
        // the turn before any fetch). A VITE_ var must exist at build/dev-server
        // start, so the suite carries its own placeholder instead of depending on
        // an untracked .env that only some checkouts have.
        // VITE_ANALYTICS_DEV: `track()` is suppressed in a dev build, and the CI e2e
        // job runs `npx playwright test` with no E2E_TARGET (i.e. `npm run dev`), so
        // without this the analytics spec captures nothing. Test-only opt-in.
        env: { VITE_WORKER_URL: 'https://e2e-worker.test', VITE_ANALYTICS_DEV: '1' },
      },
});
