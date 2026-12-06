// Playwright smoke-suite config.
//
// Scope: the thinnest possible golden-path coverage — one test per
// user-visible flow that would make the app unusable if it broke.
// Target wall-clock < 3 min on CI so the suite is cheap to run on
// every PR and doesn't become the merge-gate bottleneck.
//
// Coverage targets (file-per-flow in ./e2e/):
//   - smoke-peek.spec.ts        — /peek renders one Drop without a session
//   - a11y.spec.ts              — axe scan of every public (unauth'd) route
//   - a11y-signed-in.spec.ts    — axe scan of /app, /take5, /settings
//   - smoke-core-loop.spec.ts   — vote → split → reply → steelman → skip
//   - smoke-login.spec.ts       — TODO: email OTP path, see ./e2e/README.md
//   - smoke-onboarding.spec.ts  — TODO: tribe pick + Drop first-vote
//   - smoke-skip-undo.spec.ts   — TODO: skip + undo opinion shift
//   - smoke-delete-account.spec.ts — TODO: /settings → delete flow
//
// The TODO flows need a provisioned test user — scaffolded in the
// README; they run behind a `smoke-authenticated` project tag so the
// unauth'd flows can CI by themselves without an auth secret.

import { defineConfig, devices } from '@playwright/test';

const BASE_URL = process.env.PLAYWRIGHT_BASE_URL ?? 'http://127.0.0.1:3000';

// Only register globalSetup when the authenticated-spec env is present;
// the unauth'd projects (smoke-peek, a11y-public) should still run on
// a vanilla local checkout without Supabase service-role creds.
const AUTH_READY =
  !!process.env.NEXT_PUBLIC_SUPABASE_URL &&
  !!process.env.SUPABASE_SERVICE_ROLE_KEY &&
  !!process.env.PLAYWRIGHT_TEST_EMAIL;

const STORAGE_STATE_PATH = './e2e/.auth/storageState.json';

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  // Run each file in isolation so a flaky test doesn't bleed state.
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : 1,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  globalSetup: AUTH_READY ? './e2e/global-setup.ts' : undefined,
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    {
      name: 'smoke-unauthenticated',
      testMatch: /smoke-(peek)\.spec\.ts/,
      use: { ...devices['Pixel 7'] },
    },
    {
      name: 'a11y-public',
      testMatch: /a11y\.spec\.ts/,
      use: { ...devices['Pixel 7'] },
    },
    {
      // Authenticated flows consume the storageState minted by
      // global-setup.ts. That setup refuses to run unless
      // NEXT_PUBLIC_SUPABASE_URL points at localhost / 127.0.0.1 AND
      // SUPABASE_SERVICE_ROLE_KEY + PLAYWRIGHT_TEST_EMAIL are set.
      // Everything is scoped to local Supabase only — the service role
      // key never leaves this repo's dev env.
      name: 'smoke-authenticated',
      testMatch: /smoke-(login|onboarding|core-loop|skip-undo|delete-account)\.spec\.ts/,
      use: { ...devices['Pixel 7'], storageState: STORAGE_STATE_PATH },
    },
    {
      // Axe scan of authenticated routes. Same storageState + local-
      // Supabase gate as smoke-authenticated.
      name: 'a11y-authenticated',
      testMatch: /a11y-signed-in\.spec\.ts/,
      use: { ...devices['Pixel 7'], storageState: STORAGE_STATE_PATH },
    },
  ],
});
