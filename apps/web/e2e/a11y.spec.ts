// A11y baseline: axe-core scan of every public (unauth'd) route.
//
// Scope: /peek, /login, /not-eligible — the three routes a logged-out
// visitor can land on. Auth'd pages (take5, drop card, comments panel,
// settings, admin/reports) need a provisioned test user and are
// deferred to a follow-up PR that pairs with smoke-authenticated.
//
// Theme coverage: the app ships dark-only today (apps/web/app/layout.tsx
// hard-codes `<html className="dark">` and no light-mode CSS exists in
// apps/web/app/globals.css or packages/ui/src/styles.css). A light-mode
// scan is therefore not meaningful and is omitted; when a toggle lands,
// extend this spec to loop both themes.
//
// Assertion: zero violations at severity `serious` or `critical`.
// `moderate` / `minor` are logged for triage but don't fail the build —
// axe flags a lot of best-practice-grade issues that aren't actual
// barriers, and gating on them would make this test a drag on every PR.

import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const PUBLIC_ROUTES = [
  { path: '/peek', name: 'peek' },
  { path: '/login', name: 'login' },
  { path: '/not-eligible', name: 'not-eligible' },
] as const;

const BLOCKING_IMPACTS = ['serious', 'critical'] as const;

for (const route of PUBLIC_ROUTES) {
  test.describe(`a11y: ${route.path} (dark theme)`, () => {
    test(`no serious/critical axe violations`, async ({ page }) => {
      await page.goto(route.path, { waitUntil: 'domcontentloaded' });
      // Wait for the page to settle — client components hydrate after
      // DOM content loaded, and axe should scan the hydrated tree.
      await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {
        // Some routes keep a connection open (e.g. tRPC subscription);
        // fall through — DOM is ready and axe can scan anyway.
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
        // Print a compact summary so CI logs are useful; the full axe
        // output is huge and unreadable in the GHA pane.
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
