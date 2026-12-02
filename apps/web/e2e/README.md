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

| Spec file                      | Scope                                      | Status  | Auth required   |
| ------------------------------ | ------------------------------------------ | ------- | --------------- |
| `smoke-peek.spec.ts`           | `/peek` renders one Drop without a session | SHIPPED | no              |
| `smoke-login.spec.ts`          | email OTP sign-in flow                     | TODO    | yes (test user) |
| `smoke-onboarding.spec.ts`     | `/onboard/*` tribe-pick + Drop first-vote  | TODO    | yes             |
| `smoke-comments.spec.ts`       | create / like / delete own comment         | TODO    | yes             |
| `smoke-skip-undo.spec.ts`      | skip + undo opinion shift                  | TODO    | yes             |
| `smoke-delete-account.spec.ts` | `/settings` → delete flow                  | TODO    | yes             |

## Authenticated specs — auth bypass

The TODO specs authenticate via the test-only bypass handler at `/api/test/auth-bypass`. The handler is **impossible to enable in production**: it 404s if `NODE_ENV === 'production'`, if `VERCEL_ENV` is set (any value), or if `PLAYWRIGHT_TEST_OTP_BYPASS_SECRET` is unset. A wrong secret also returns 404 (not 403) so an attacker can't distinguish "route disabled" from "secret wrong". The secret compare is constant-time.

### Env

- `PLAYWRIGHT_TEST_EMAIL` — the test user's email (one re-used across runs; auto-created on first use).
- `PLAYWRIGHT_TEST_OTP_BYPASS_SECRET` — any high-entropy string (e.g. `openssl rand -hex 32`); the handler and the Playwright spec must agree on the value. NEVER set this env on Vercel or Railway.

### Flow

```ts
// 1. POST to the bypass handler.
const r = await request.post('/api/test/auth-bypass', {
  data: {
    email: process.env.PLAYWRIGHT_TEST_EMAIL,
    secret: process.env.PLAYWRIGHT_TEST_OTP_BYPASS_SECRET,
  },
});
const { actionLink } = await r.json();

// 2. Visit the action_link URL; Supabase redirects to /auth/callback
//    with the session cookie set.
await page.goto(actionLink);
await page.waitForURL(/\/(onboard|$)/);
```

## axe a11y

Once the first authenticated spec lands, each spec file imports `@axe-core/playwright` and asserts no serious / critical findings on the key screens. The `/peek` spec intentionally skips axe until the shared helper is in place — one new dependency at a time.

## CI wiring

`.github/workflows/playwright-smoke.yml` runs the suite on PRs that touch `apps/web/**` or carry the `run-playwright` label. The authenticated project only runs when `PLAYWRIGHT_TEST_EMAIL` is set in the repo environment.
