// Minimal proof that globalSetup's storageState is a working session:
// open the authenticated home at `/`, see the primary bottom nav
// render (server-side gated on `supabase.auth.getUser()` in
// `app/(app)/layout.tsx`). If the cookies aren't a real session,
// `(app)/layout` redirects to `/login` and the nav never appears.
//
// Deliberately smaller than smoke-core-loop.spec.ts: no seed fixture,
// no DB writes, no DropCard interaction. Just proves the harness.

import { expect, test } from '@playwright/test';

test('globalSetup storageState renders the authenticated shell', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  // (app)/layout.tsx emits <nav aria-label="Primary"> only when
  // getUser() returns a session. On an unauth'd request, the layout
  // redirects to /login — nav will be absent.
  const nav = page.getByRole('navigation', { name: 'Primary' });
  await expect(nav).toBeVisible({ timeout: 15_000 });
  await expect(nav.getByRole('link', { name: 'Home' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Profile' })).toBeVisible();
  // We never redirected through /login — assert current URL is NOT it.
  expect(new URL(page.url()).pathname).not.toBe('/login');
});
