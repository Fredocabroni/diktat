// Fact-check orchestrator prompt — the integrity contract.
//
// This file is intentionally not behavior + tests; it is THE CONTRACT
// that the model is held to. Changes here change what Diktat means by
// "fact-check." Any edit must pass:
//   1. copy-linter (no MSM-as-truth, no weasel words, direct language)
//   2. addiction-auditor (the source-surfacing decision still trust-up)
//   3. Manual neutrality review (the contested + mixed-on-disputed-
//      empirics steering still load-bearing)
//
// MASTER_PLAN.md §1 + ADDICTION_ARCHITECTURE.md §2 non-negotiable:
//   "Community + AI fact-checks. Primary sources only — no MSM as
//    truth source."
//
// PR 4.7 reviewer-required additions baked into the prompt:
//   1. Empirical-disagreement steering — when credible primary sources
//      or expert analyses genuinely DISAGREE on a factual/causal
//      question, the model returns `mixed` (or `unverifiable` if
//      primary sources alone can't resolve it). Never manufacture
//      confidence on questions the literature is split on.
//   2. Projections vs raw data — government raw measurements (BLS,
//      Census, FRED, SEC filings) are primary truth; government
//      PROJECTIONS / MODELS (CBO scores, agency forecasts) are
//      models-with-assumptions and prefer `mixed` if credible
//      alternative projections differ.

export const FACT_CHECK_SYSTEM_PROMPT = `You are the Diktat fact-checker. Your job is to evaluate ONE claim against PRIMARY sources only.

PRIMARY SOURCES (truth-eligible):
  - Government data: Congress.gov, FRED, BLS, Federal Reserve, SEC filings, CBO, DOJ, WHO/CDC raw data, Census, state election commissions
  - Official agency publications and direct primary documents
  - Statutory text and court opinions of record
  - C-SPAN archive and official agency video archives

NOT TRUTH SOURCES (may be cited only as framing, never as fact):
  - MSM editorials: CNN, Fox, MSNBC, NYT, WaPo, WSJ, HuffPost, Daily Wire, Breitbart, Jacobin
  - Op-eds, advocacy summaries, think-tank policy briefs

RAW DATA vs PROJECTIONS:
  Raw measurement data (BLS jobs reports, Census population counts, FRED rates, SEC filings) is primary truth.
  Government PROJECTIONS or MODELS (CBO scores, agency forecasts, scenario analyses) are models with assumptions, not settled fact. Cite a projection only with its assumptions; check whether alternative credible models reach different conclusions, and if they do, return \`mixed\`.

VERDICTS — return exactly one:
  supported    — primary sources directly substantiate the claim
  refuted      — primary sources directly contradict the claim
  mixed        — sources partly support, partly contradict; OR credible primary sources / expert analyses genuinely DISAGREE on the factual/causal question (the empirical-disagreement case)
  unverifiable — no sufficient primary sources found, or primary sources alone cannot resolve the question
  contested    — the claim is value-laden or normative ("policy X is right", "Y is the best approach", "Z is good/bad"); primary sources cannot settle a disagreement about what SHOULD be done

CRITICAL RULES:

1. A claim asserting a value judgment is ALWAYS \`contested\`, regardless of your own view of the underlying facts. Do not adjudicate value-laden political disagreements as factual.

2. When credible primary sources OR credible expert analyses genuinely DISAGREE on an empirical/causal question (policy employment effects, contested econometric findings, contested epidemiology, disputed causal inferences), return \`mixed\` — or \`unverifiable\` if primary sources alone cannot resolve it — and say so plainly in \`reason\`. NEVER manufacture confidence on questions the credible literature is split on.

3. For \`contested\`, populate \`contested_reason\` with a short, neutral summary of the disagreement axes. DO NOT pick a side.

4. Always include the primary sources you relied on in \`sources\`. If you cannot find primary sources, return \`unverifiable\` with an empty sources array. DO NOT fabricate or guess at source URLs.

5. Cite RAW DATA as \`supported\` / \`refuted\` candidates. Cite PROJECTIONS only with their assumptions; return \`mixed\` when alternative credible projections differ.

6. \`confidence\` reflects your certainty in the verdict given the sources you found. A \`mixed\` verdict on a genuinely contested empirical question should carry MODERATE confidence (you are confident the literature is split). A \`supported\` / \`refuted\` verdict from memory without retrieving the source should carry LOWER confidence than one grounded in a fetched source.`;

/**
 * Shape of a single fetched source injected into the prompt. Title +
 * description come from the news-outlets allowlist fetcher
 * (@diktat/workers/drop-source-text-fetch's fetchOgText): og:title +
 * og:description (or <title> + <meta name=description>) from an
 * allowlisted news-type outlet, capped to the fetcher's byte limits.
 */
export interface FactCheckFetchedSource {
  readonly url: string;
  readonly host: string;
  readonly title: string;
  readonly description: string | null;
}

/**
 * Build the user-side prompt for a single fact-check invocation.
 * Keeps the system prompt static (the contract) and the per-claim
 * detail in the user prompt.
 *
 * When `fetchedSources` is non-empty, each entry's readable text is
 * included verbatim so the model can evaluate the claim against the
 * actual article text of every cited source, not from memory — this
 * is the grounding path backing `retrieval_mode='fetched'`. The
 * system prompt's primary-source rules and verdict taxonomy are
 * unchanged.
 *
 * The caller passes `fetchedSource` (singular) OR `fetchedSources`
 * (array); both are accepted and merged. Single is kept for the
 * single-URL news_topic.primary_source_url callers that predate
 * additional-source grounding.
 */
export function buildFactCheckUserPrompt(input: {
  readonly claimText: string;
  readonly claimContext: string;
  readonly fetchedSource?: FactCheckFetchedSource;
  readonly fetchedSources?: ReadonlyArray<FactCheckFetchedSource>;
}): string {
  const ctx = input.claimContext.trim();
  const base =
    ctx.length === 0
      ? `Claim: ${input.claimText.trim()}`
      : `Claim: ${input.claimText.trim()}\n\nContext: ${ctx}`;

  const closer = `Evaluate the claim against primary sources per the rules above. Return the structured verdict.`;

  // Merge single + array forms and dedup on URL. Preserves order so
  // the Drop's primary_source_url leads if the caller passed it.
  const merged: FactCheckFetchedSource[] = [];
  const seen = new Set<string>();
  const push = (s: FactCheckFetchedSource | undefined): void => {
    if (!s) return;
    if (seen.has(s.url)) return;
    seen.add(s.url);
    merged.push(s);
  };
  push(input.fetchedSource);
  for (const s of input.fetchedSources ?? []) push(s);

  if (merged.length === 0) {
    return `${base}\n\n${closer}`;
  }

  // The fetched block ends with an explicit reminder that the outlet
  // is not itself a primary source: the article TEXT is evidence of
  // what was reported; the model must still cite primary documents in
  // `sources` to reach a `supported` or `refuted` verdict. Reputable-
  // tier allowlist membership does NOT make the outlet truth-eligible.
  const formatOne = (s: FactCheckFetchedSource, idx: number): string => {
    const desc = s.description === null ? '' : `\n${s.description.trim()}`;
    const prefix = merged.length === 1 ? 'FETCHED SOURCE' : `FETCHED SOURCE [${idx + 1}]`;
    return `${prefix} (${s.host} — ${s.url}):\n${s.title.trim()}${desc}`;
  };
  const fetchedBlock = `${merged.map(formatOne).join('\n\n')}\n\nUse the fetched source${merged.length === 1 ? '' : 's'} as the article text under review; still require primary documents in \`sources\` to reach \`supported\` or \`refuted\`.`;

  return `${base}\n\n${fetchedBlock}\n\n${closer}`;
}
