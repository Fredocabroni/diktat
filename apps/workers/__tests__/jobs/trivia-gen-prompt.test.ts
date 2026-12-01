import { describe, expect, it } from 'vitest';

import {
  TRIVIA_CATEGORY_PRECISION_RULES,
  TRIVIA_SOURCE_HOST_ALLOWLIST,
  buildGeneratorSystemPrompt,
} from '../../src/jobs/trivia-gen.js';

// Unit-tests only, no paid AI runs. These pin the prompt-level
// invariants that moved the trivia seed's verify-rate from ~50% to
// passing — a primary-source host allowlist and a defense_budget
// precision rule. See CLAUDE.md "Deferred / Known issues · Generator
// source quality".

describe('buildGeneratorSystemPrompt — host allowlist', () => {
  it('embeds every allowlisted host verbatim', () => {
    const prompt = buildGeneratorSystemPrompt('presidency_powers', [3, 6]);
    for (const host of TRIVIA_SOURCE_HOST_ALLOWLIST) {
      expect(prompt).toContain(host);
    }
  });

  it('names the allowlist as a hard constraint, not a hint', () => {
    const prompt = buildGeneratorSystemPrompt('presidency_powers', [3, 6]);
    expect(prompt).toContain('MUST');
    expect(prompt).toMatch(/allowlist/i);
  });

  it('does not include the previously-leaky legacy hint set', () => {
    // The pre-fix prompt named "govtrack/ballotpedia/opensecrets"
    // inline with .gov/.org glob wording that let any .gov subdomain
    // through — which is how `fec.gov` dead-URL questions slipped in.
    const prompt = buildGeneratorSystemPrompt('presidency_powers', [3, 6]);
    expect(prompt).not.toMatch(/\.gov, \.org/);
    expect(prompt).not.toMatch(/\.org govtrack/);
  });

  it('includes the issuing-primary preference', () => {
    const prompt = buildGeneratorSystemPrompt('scotus_rulings', [3, 6]);
    expect(prompt).toMatch(/supremecourt\.gov over/i);
    expect(prompt).toMatch(/congress\.gov over/i);
  });
});

describe('buildGeneratorSystemPrompt — difficulty band', () => {
  it('interpolates the difficulty band inclusively', () => {
    const prompt = buildGeneratorSystemPrompt('scotus_rulings', [4, 7]);
    expect(prompt).toContain('difficulty between 4 and 7');
  });
});

describe('buildGeneratorSystemPrompt — category precision rules', () => {
  it('appends the defense_budget precision rule only for that category', () => {
    const defense = buildGeneratorSystemPrompt('defense_budget', [3, 6]);
    expect(defense).toContain('requested');
    expect(defense).toContain('authorized');
    expect(defense).toContain('enacted');
    expect(defense).toContain('fiscal year');
    expect(defense).toContain('NDAA');

    const other = buildGeneratorSystemPrompt('presidency_powers', [3, 6]);
    expect(other).not.toContain('requested');
    expect(other).not.toContain('authorized');
    expect(other).not.toContain('NDAA');
  });

  it('TRIVIA_CATEGORY_PRECISION_RULES exposes defense_budget', () => {
    expect(TRIVIA_CATEGORY_PRECISION_RULES.defense_budget).toBeDefined();
    expect(TRIVIA_CATEGORY_PRECISION_RULES.defense_budget).toMatch(/requested/);
  });
});

describe('TRIVIA_SOURCE_HOST_ALLOWLIST', () => {
  it('holds the known primary hosts for the 10 MASTER_PLAN categories', () => {
    // Spot-check: each of these is the issuing primary for at least
    // one shipping question category. A regression here (drop of a
    // host) tightens the net past what the generator can satisfy.
    const required = [
      'congress.gov',
      'supremecourt.gov',
      'whitehouse.gov',
      'fec.gov',
      'bls.gov',
      'fred.stlouisfed.org',
      'defense.gov',
      'cdc.gov',
    ];
    for (const host of required) {
      expect(TRIVIA_SOURCE_HOST_ALLOWLIST).toContain(host);
    }
  });

  it('does not include the legacy secondary mirror the generator used to wander to', () => {
    // supreme.justia.com was the single biggest driver of
    // verifier-rejection in the Phase 3.5 seed debug.
    expect(TRIVIA_SOURCE_HOST_ALLOWLIST).not.toContain('supreme.justia.com');
    expect(TRIVIA_SOURCE_HOST_ALLOWLIST).not.toContain('justia.com');
  });
});
