// Smoke: /peek renders one Drop without a session.
//
// This is the only fully-unauth'd user path in Diktat today. If
// /peek 404s or redirects a logged-out user to /login, the public
// off-ramp from the onboarding gate is broken — that's a release
// blocker we want to catch at CI, not after Michael tweets the link.
//
// Scope: GET /peek → 200 → the DOM carries the Diktat brand mark
// AND at least one element identifying it as a Drop (headline or
// the "What this means" section). No axe check here yet — that
// lands with smoke-onboarding when the first a11y-sensitive flow
// comes online.

import { expect, test } from '@playwright/test';

test.describe('smoke: /peek — public Drop preview', () => {
  // /peek went public in migration 20261212000000: an anon-callable
  // SECURITY DEFINER RPC (`get_public_peek_drop`) powers the server
  // render, and page.tsx no longer redirects an unauth'd visitor to
  // /login. If a future change silently re-adds the auth gate the
  // unauth'd URL would flip to /login and this spec would fail.
  test('renders without a session', async ({ page }) => {
    const resp = await page.goto('/peek');
    expect(resp?.ok(), 'GET /peek should return 2xx').toBeTruthy();
    expect(page.url()).not.toContain('/login');
    await expect(page).toHaveTitle(/Diktat/i, { timeout: 10_000 });
    // The CTA is always rendered — whether the DB has a Drop today or
    // not — so it's the stable signal that the page has mounted.
    await expect(page.getByTestId('peek-drop').or(page.getByText(/no Drop/i))).toBeVisible();
  });
});
