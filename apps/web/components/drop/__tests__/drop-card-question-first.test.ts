// Source-level pins for the question-first Drop layout
// (NEXT_PUBLIC_QUESTION_DROP_ENABLED + migration 20261206000000).
// vitest.config.ts scopes the suite to Node env, so React rendering is
// not exercised here; the tests read DropCard.tsx as source and assert
// the structural invariants the layout depends on.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const DROP_CARD = readFileSync(new URL('../DropCard.tsx', import.meta.url), 'utf8');
const FLAGS = readFileSync(new URL('../../../lib/flags.ts', import.meta.url), 'utf8');

describe('isQuestionDropEnabled — NEXT_PUBLIC_QUESTION_DROP_ENABLED flag', () => {
  it('is defined in apps/web/lib/flags.ts, default on, read from NEXT_PUBLIC_QUESTION_DROP_ENABLED', () => {
    expect(FLAGS).toMatch(/export function isQuestionDropEnabled\(\): boolean/);
    expect(FLAGS).toMatch(/process\.env\.NEXT_PUBLIC_QUESTION_DROP_ENABLED !== 'false'/);
  });
});

describe('DropCard — question-first debate payload surface', () => {
  it('DropCardTopic shape carries the 4 nullable debate fields', () => {
    expect(DROP_CARD).toMatch(/readonly debateQuestion\?: string \| null/);
    expect(DROP_CARD).toMatch(/readonly debateContext\?: string \| null/);
    expect(DROP_CARD).toMatch(/readonly debateForShort\?: string \| null/);
    expect(DROP_CARD).toMatch(/readonly debateAgainstShort\?: string \| null/);
  });

  it('questionFirst gate requires the flag AND all four debate fields present', () => {
    // All four are required — a missing side or a missing context falls
    // the card back to the legacy layout. The flag alone is not enough;
    // a legacy row without the debate fields never renders the new card.
    expect(DROP_CARD).toMatch(
      /const questionFirst =\s*isQuestionDropEnabled\(\) &&\s*!!topic\.debateQuestion &&\s*!!topic\.debateContext &&\s*!!topic\.debateForShort &&\s*!!topic\.debateAgainstShort/,
    );
  });

  it('question-first layout uses debateQuestion as the h1 (with drop-question-<id> label target)', () => {
    expect(DROP_CARD).toMatch(
      /const headingId = questionFirst \? `drop-question-\$\{topic\.id\}` : `drop-headline-\$\{topic\.id\}`/,
    );
    expect(DROP_CARD).toMatch(/aria-labelledby=\{headingId\}/);
    expect(DROP_CARD).toMatch(/\{topic\.debateQuestion\}/);
    expect(DROP_CARD).toMatch(/\{topic\.debateContext\}/);
  });

  it('question-first layout renders DebateShortSides with for/against paraphrases', () => {
    expect(DROP_CARD).toMatch(/<DebateShortSides/);
    expect(DROP_CARD).toMatch(/forShort=\{topic\.debateForShort!\}/);
    expect(DROP_CARD).toMatch(/againstShort=\{topic\.debateAgainstShort!\}/);
  });

  it('DebateShortSides declares the "Read the arguments" disclosure with a native <details>', () => {
    expect(DROP_CARD).toMatch(/function DebateShortSides/);
    expect(DROP_CARD).toMatch(/<details/);
    expect(DROP_CARD).toMatch(/Read the arguments/);
    expect(DROP_CARD).toMatch(/data-component="DebateShortSides\.ReadMore"/);
  });

  it('legacy branch still renders topic.headline + source_title + summary when questionFirst is false', () => {
    // Both rendering paths co-exist. The questionFirst branch must not
    // delete the legacy structure — otherwise pre-migration rows (every
    // row in prod on day 1) render blank.
    expect(DROP_CARD).toMatch(/questionFirst \? \(/);
    expect(DROP_CARD).toMatch(/\{topic\.headline\}/);
    expect(DROP_CARD).toMatch(/Source · \{topic\.sourceTitle\}/);
    expect(DROP_CARD).toMatch(/\{topic\.summary\}/);
  });

  it('data-layout attribute surfaces which branch rendered (question_first | legacy)', () => {
    // This is the hook the e2e suite + the Playwright smoke suite can
    // read to tell which layout is in play without probing the DOM.
    expect(DROP_CARD).toMatch(/data-layout=\{questionFirst \? 'question_first' : 'legacy'\}/);
  });

  it('source pill renders host only (not raw URL), from parsePrimaryUrl', () => {
    // Shared across both layouts — primary + additional_sources pills
    // below the article content. Hosts are parsed via new URL().host
    // and stripped of the `www.` prefix.
    expect(DROP_CARD).toMatch(/\{p\.host\}/);
    expect(DROP_CARD).toMatch(/u\.host\.replace\(\/\^www\\\.\/, ''\)/);
  });

  it('additional_sources render alongside the primary pill (one Drop shows every outlet)', () => {
    // After the "only NPR" Netanyahu /peek Drop: every allowlisted outlet
    // from the same GDELT cluster that passed the S3 invariant renders
    // its own pill, deduped by host, capped at 5.
    expect(DROP_CARD).toMatch(/<SourcePills /);
    expect(DROP_CARD).toMatch(/additional=\{topic\.additionalSources\}/);
    expect(DROP_CARD).toMatch(/MAX_SOURCE_PILLS\s*=\s*5/);
  });

  it('stance grid, lock-in, SplitBar, and WhySourcesDialog are unchanged by the question-first branch', () => {
    // These live after the layout branch and are reached by BOTH
    // layouts. The question-first card is a hero swap — nothing below
    // the card content changes.
    expect(DROP_CARD).toMatch(/role="group" aria-label="Stance"/);
    expect(DROP_CARD).toMatch(/data-component="DropCard\.LockItInButton"/);
    expect(DROP_CARD).toMatch(/<SplitBar/);
    expect(DROP_CARD).toMatch(/<WhySourcesDialog/);
  });
});
