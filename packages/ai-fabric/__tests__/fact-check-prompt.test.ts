// Unit coverage for buildFactCheckUserPrompt's multi-source path.
// The orchestrator contract is tested in apps/workers; here we only
// assert the prompt-string shape — enough to catch a merge-dedup or
// numbering regression without re-mocking Supabase.

import { describe, expect, it } from 'vitest';

import {
  buildFactCheckUserPrompt,
  type FactCheckFetchedSource,
} from '../src/prompts/fact-check.js';

const CLAIM = { claimText: 'Unemployment fell 0.2 pp in Q3.', claimContext: 'BLS release.' };

const S1: FactCheckFetchedSource = {
  url: 'https://apnews.com/article/x',
  host: 'apnews.com',
  title: 'AP: Unemployment fell',
  description: 'The Bureau of Labor Statistics reported.',
};
const S2: FactCheckFetchedSource = {
  url: 'https://reuters.com/world/y',
  host: 'reuters.com',
  title: 'Reuters: Jobs report',
  description: 'Reuters wire text.',
};

describe('buildFactCheckUserPrompt', () => {
  it('omits fetched block when no sources', () => {
    const p = buildFactCheckUserPrompt({ ...CLAIM });
    expect(p).not.toContain('FETCHED SOURCE');
    expect(p).toContain('Claim:');
    expect(p).toContain('Context:');
  });

  it('single source: no numbering, singular reminder', () => {
    const p = buildFactCheckUserPrompt({ ...CLAIM, fetchedSource: S1 });
    expect(p).toContain('FETCHED SOURCE (apnews.com');
    expect(p).not.toContain('[1]');
    expect(p).toContain('Use the fetched source as the article');
  });

  it('two sources via fetchedSources: numbered, plural reminder', () => {
    const p = buildFactCheckUserPrompt({ ...CLAIM, fetchedSources: [S1, S2] });
    expect(p).toContain('FETCHED SOURCE [1] (apnews.com');
    expect(p).toContain('FETCHED SOURCE [2] (reuters.com');
    expect(p).toContain('Use the fetched sources as the article');
    // Order preserved.
    expect(p.indexOf('[1]')).toBeLessThan(p.indexOf('[2]'));
  });

  it('merges fetchedSource + fetchedSources and dedupes on URL', () => {
    const p = buildFactCheckUserPrompt({
      ...CLAIM,
      fetchedSource: S1,
      fetchedSources: [S1, S2],
    });
    // S1 appears exactly once (dedup on url).
    expect(p.match(/apnews\.com — https/g)?.length).toBe(1);
    expect(p).toContain('reuters.com');
    expect(p).toContain('FETCHED SOURCE [1]');
    expect(p).toContain('FETCHED SOURCE [2]');
  });
});
