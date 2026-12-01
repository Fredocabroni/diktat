// Source-level pins for the /admin/reports error + empty copy.
// vitest.config.ts scopes the suite to Node env, so the page is read
// as source and the invariants asserted textually (same pattern as
// drop-card-question-first.test.ts).

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const PAGE = readFileSync(new URL('../admin/reports/page.tsx', import.meta.url), 'utf8');

describe('/admin/reports — error + empty states', () => {
  it('never renders the raw error.message to the DOM', () => {
    // "Load failed: {error.message}" was the pre-fix copy. The fix
    // logs error.message server-side and shows a generic line.
    expect(PAGE).not.toMatch(/Load failed:\s*\{error\.message\}/);
    expect(PAGE).not.toMatch(/\{error\.message\}/);
  });

  it('logs the raw error.message in a structured server-side line', () => {
    expect(PAGE).toMatch(/event:\s*'admin\.reports\.load_failed'/);
    expect(PAGE).toMatch(/message:\s*error\.message/);
  });

  it('shows a generic user-facing error copy', () => {
    expect(PAGE).toMatch(/Something went wrong loading reports/);
    expect(PAGE).toMatch(/Try again in a minute/);
  });

  it('renders an empty state when no rows are open', () => {
    expect(PAGE).toMatch(/rows\.length === 0/);
    expect(PAGE).toMatch(/No open reports/);
    expect(PAGE).toMatch(/Nothing to triage right now/);
  });
});
