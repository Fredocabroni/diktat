# Playwright smoke suite

Golden-path smoke-test skeleton. Target wall-clock **< 3 min on CI** so the suite is cheap to run on every PR without becoming the merge-gate bottleneck.

## Running locally

```bash
# one-time install (adds ~300 MB of browsers to the local cache)
pnpm --filter=@diktat/web exec playwright install chromium

# start the dev server in one terminal
pnpm --filter=@diktat/web dev

# run the smoke suite in another terminal
pnpm --filter=@diktat/web exec playwright test
```

## Coverage map

| Spec file                      | Scope                                               | Status  | Auth required   |
| ------------------------------ | --------------------------------------------------- | ------- | --------------- |
| `smoke-peek.spec.ts`           | `/peek` renders one Drop without a session          | SHIPPED | no              |
| `a11y.spec.ts`                 | axe scan of public routes (peek / login / not-elig) | SHIPPED | no              |
| `smoke-core-loop.spec.ts`      | vote → split → reply → steelman → skip              | SHIPPED | yes (test user) |
| `a11y-signed-in.spec.ts`       | axe scan of `/app`, `/take5`, `/settings`           | SHIPPED | yes             |
| `smoke-login.spec.ts`          | email OTP sign-in flow                              | TODO    | yes (test user) |
| `smoke-onboarding.spec.ts`     | `/onboard/*` tribe-pick + Drop first-vote           | TODO    | yes             |
| `smoke-skip-undo.spec.ts`      | skip + undo opinion shift (cross-tab persistence)   | TODO    | yes             |
| `smoke-delete-account.spec.ts` | `/settings` → delete flow                           | TODO    | yes             |

## Authenticated specs — how the session is minted

Authentication happens in `e2e/global-setup.ts` once per `playwright test` run, not inside any spec. The setup uses the **local Supabase** admin API (`service_role`) to idempotently create a test user, generate a `magiclink`, visit it in headless chromium, then save the resulting browser `storageState` to `e2e/.auth/storageState.json` (gitignored). Every `smoke-authenticated` spec reuses that storage state via `use: { storageState: ... }` in `playwright.config.ts`.

No app-route surface, no handler, no tRPC procedure. The admin credential never leaves `global-setup.ts`; its only output is a JSON file on disk.

### Hard invariant: LOCAL SUPABASE ONLY

`global-setup.ts` refuses to run unless **all four** gates pass:

1. `new URL(NEXT_PUBLIC_SUPABASE_URL).hostname` is exactly `localhost` or `127.0.0.1`. Anything else — including `*.supabase.co`, LAN IPs, or hostnames containing `localhost` — hard-throws `NonLocalSupabaseError` before any network call.
2. `SUPABASE_SERVICE_ROLE_KEY` is set (non-empty).
3. `PLAYWRIGHT_TEST_EMAIL` is set (non-empty).
4. `process.env.NODE_ENV !== 'production'`.

The gate is unit-tested in `e2e/__tests__/global-setup-guards.test.ts` — including rejection of `supabase.co`, LAN IPs, IPv6 `[::1]`, hostnames fuzzy-matching `localhost`, and userinfo-smuggling URLs like `http://127.0.0.1@evil.com`.

### Local setup

```bash
# 1. Start local Supabase (default 127.0.0.1:54321)
supabase start

# 2. Export creds into your shell (from `supabase status`)
export NEXT_PUBLIC_SUPABASE_URL="http://127.0.0.1:54321"
export SUPABASE_SERVICE_ROLE_KEY="<local service_role from supabase status>"
export PLAYWRIGHT_TEST_EMAIL="e2e+local@diktat.test"

# 3. Run the suite — globalSetup fires automatically
pnpm --filter=@diktat/web exec playwright test
```

Without those three env vars, Playwright skips `globalSetup` entirely and the `smoke-authenticated` project effectively no-ops (its storageState file is missing). The unauthenticated projects (`smoke-peek`, `a11y-public`) still run on a vanilla checkout.

## axe a11y

Once an authenticated storageState is available, each authenticated spec can import `@axe-core/playwright` and assert no serious / critical findings on the key screens. The `/peek` spec intentionally skips axe until the shared helper is in place — one new dependency at a time.

## CI wiring

`.github/workflows/playwright-smoke.yml` runs the suite on PRs that touch `apps/web/**` or carry the `run-playwright` label. The authenticated project only runs when `NEXT_PUBLIC_SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` + `PLAYWRIGHT_TEST_EMAIL` are all set in the CI environment AND `NEXT_PUBLIC_SUPABASE_URL` points at a local Supabase.

### `smoke-core-loop` + `a11y-authenticated` gating

The two new auth'd projects (`smoke-authenticated` now matching `smoke-core-loop.spec.ts`, plus the new `a11y-authenticated` project) are **not yet wired into `playwright-smoke.yml`'s CI step list**. Policy: wire them in only after the spec has passed **three consecutive local runs** against a seeded local Supabase. To enable, add `--project=smoke-authenticated --project=a11y-authenticated` to the playwright command in `.github/workflows/playwright-smoke.yml`, step `Run unauthenticated smoke project` (and rename that step).

## Seed fixture

`fixtures/seed-core-loop.ts` (service-role, local-Supabase only) wipes any existing `is_drop=true` rows and inserts:

- one question-first `news_topics` row (slug `e2e-core-loop-<ms>`, all four debate fields non-null, `drop_at` 60s in the past),
- a second user B (`e2e+userb@diktat.test`) via `admin.createUser`,
- one `opinion_shifts` row (user B, `after_position = -1`),
- one top-level `comments` row (user B, stance `disagree`).

The spec signs in as user A via the global-setup storageState, votes agree, then replies with the steelman toggle on. The RPC accepts cross-stance steelman replies on a top-level parent.
