// Source-level pins for the public /peek off-ramp.
// vitest-node; no React rendering. The invariants this test keeps
// green (updated for migration 20261212000000):
//   - /peek never redirects an unauth'd visitor to /login.
//   - /peek still redirects an already-onboarded user to Home so it
//     stays strictly a pre-onboarding (or logged-out) surface.
//   - the page fetches today's Drop via the anon-callable
//     `get_public_peek_drop` RPC — not trpc.feed.list, not any
//     authed path.
//   - the client renders the question-first content directly (no
//     DropCard, no CommentsPanel, no AP surface).
//   - the welcome page still links to /peek.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const PAGE = readFileSync(new URL('../peek/page.tsx', import.meta.url), 'utf8');
const CLIENT = readFileSync(new URL('../peek/PeekClient.tsx', import.meta.url), 'utf8');
const WELCOME = readFileSync(new URL('../onboard/welcome/page.tsx', import.meta.url), 'utf8');

describe('/peek server — public reach, onboarded-user bounce', () => {
  it("does NOT redirect unauth'd visitors to /login", () => {
    // The whole point of this PR: /peek is truly public. If the page
    // ever re-adds this redirect, the smoke-peek spec will fail too,
    // but a source-level pin catches it at unit-test speed.
    expect(PAGE).not.toMatch(/if \(!user\) redirect\('\/login'\)/);
  });

  it('bounces an already-onboarded signed-in user to Home', () => {
    expect(PAGE).toMatch(/profile\?\.onboarded_at\)[\s\S]*?redirect\('\/'\)/);
  });

  it("fetches today's Drop via the anon RPC, not trpc.feed.list", () => {
    expect(PAGE).toMatch(/supabase\.rpc\('get_public_peek_drop'\)/);
    expect(PAGE).not.toMatch(/trpc\.feed\.list/);
  });
});

describe('/peek client — read-only question-first render', () => {
  it('receives the RPC payload as a prop — no trpc in the client', () => {
    expect(CLIENT).not.toMatch(/trpc\./);
    expect(CLIENT).toMatch(/PublicPeekDrop/);
  });

  it('renders the question-first columns directly — no DropCard', () => {
    expect(CLIENT).not.toMatch(/<DropCard/);
    expect(CLIENT).toMatch(/debate_question/);
    expect(CLIENT).toMatch(/debate_for_short/);
    expect(CLIENT).toMatch(/debate_against_short/);
  });

  it('exposes a vote CTA — unauth path goes to /login, authed to /', () => {
    expect(CLIENT).toMatch(/data-component="PeekClient\.VoteCta"/);
    expect(CLIENT).toContain("'/login'");
    expect(CLIENT).toContain('sign in to vote');
  });

  it('does NOT mount CommentsPanel or any AP / tier surface', () => {
    expect(CLIENT).not.toMatch(/CommentsPanel/);
    expect(CLIENT).not.toMatch(/\bcurrent_ap\b/);
    expect(CLIENT).not.toMatch(/tier_id/);
  });

  it('source-url helper requires https:// — refuses javascript: / data: / http:', () => {
    // A direct DB insert of a non-https source URL must NOT reach an
    // anchor href. The helper's single-gate shape is the invariant.
    expect(CLIENT).toMatch(/startsWith\('https:\/\/'\)/);
  });

  it('refuses engagement anti-patterns on the peek surface', () => {
    const bodyStart = CLIENT.indexOf("'use client'");
    expect(bodyStart).toBeGreaterThan(-1);
    const body = CLIENT.slice(bodyStart);
    for (const bad of ['confetti', '🎉', '🔥', '🏆', 'trending', 'HOT']) {
      expect(body).not.toContain(bad);
    }
  });
});

describe('/onboard/welcome — "look around first" link', () => {
  it('still links to /peek from the welcome screen', () => {
    expect(WELCOME).toMatch(/data-component="OnboardWelcome\.PeekLink"/);
    expect(WELCOME).toMatch(/href="\/peek"/);
    expect(WELCOME).toContain('look around first');
  });
});
