// A11y baseline: axe-core scan of the authenticated routes.
//
// Complements a11y.spec.ts (public routes). Reuses the storageState
// minted by global-setup.ts (test user A = PLAYWRIGHT_TEST_EMAIL) so
// routes under (app) layout render as a signed-in user.
//
// Scope: /app, /take5, /settings. Deeper surfaces (/battles/[id], the
// comments-expanded Drop card, admin routes) are deferred — they
// either need a deterministic seed to render (Drop card body is
// state-dependent) or operator-only gating.
//
// Theme: dark-only, same as a11y.spec.ts. Zero violations at
// severity serious / critical. moderate / minor are logged, not
// gated on.

import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const SIGNED_IN_ROUTES = [
  { path: '/app', name: 'app' },
  { path: '/take5', name: 'take5' },
  { path: '/settings', name: 'settings' },
] as const;

const BLOCKING_IMPACTS = ['serious', 'critical'] as const;

for (const route of SIGNED_IN_ROUTES) {
  test.describe(`a11y signed-in: ${route.path} (dark theme)`, () => {
    test(`no serious/critical axe violations`, async ({ page }) => {
      await page.goto(route.path, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {
        // Some routes keep a connection open (tRPC query); DOM is
        // ready, axe can scan.
      });

      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
        .analyze();

      const blocking = results.violations.filter((v) =>
        BLOCKING_IMPACTS.includes(v.impact as (typeof BLOCKING_IMPACTS)[number]),
      );

      if (blocking.length > 0) {
        const summary = blocking.map((v) => ({
          id: v.id,
          impact: v.impact,
          help: v.help,
          nodes: v.nodes.length,
          firstTarget: v.nodes[0]?.target,
        }));
        // eslint-disable-next-line no-console
        console.log(
          `a11y:${route.name}: ${blocking.length} blocking violation(s) —`,
          JSON.stringify(summary, null, 2),
        );
      }

      expect(blocking, `serious/critical axe violations on ${route.path}`).toEqual([]);
    });
  });
}
