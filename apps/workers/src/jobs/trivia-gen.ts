// Trivia question generation pipeline.
//
// Two-AI consensus design (per MASTER_PLAN.md §4):
//   1. Generator: Sonnet 4.6 produces a batch of trivia drafts in a
//      structured Zod shape. Routing falls back to GPT-5 if Sonnet
//      errors out the chain.
//   2. Verifier: a second invoke targets `sourced_factcheck`, which
//      routes to Perplexity Sonar (when its key is set) or Claude Opus
//      with extended thinking otherwise — DIFFERENT model family from
//      the generator so the verifier can't agree with its own
//      hallucination.
//   3. Source URL HEAD check: must return 200 OK or the draft is
//      auto-rejected regardless of AI consensus.
//
// `verified=true` is set only when the verifier agrees with the
// generator's `correct_index` AND the confidence is >= 0.75 AND the
// HEAD check passes. Unverified drafts still write but with
// `verified=false`; RLS hides them from clients (see migration 0004).
//
// Convention: `verified_by_user_id IS NULL AND verified = true` means
// "AI-consensus auto-approved". A future migration can add an
// enum-typed `verified_by` column when human-mod tooling lands; the
// existing column stays the source of truth for human approvals.

import { scrubMessage } from '@diktat/shared/alerts';

import type { ServiceClient } from '../supabase.js';
import type { Logger } from '../logger.js';
import type { invoke as fabricInvoke, ProviderEnv } from '@diktat/ai-fabric';
import { runHeadCheck as runSharedHeadCheck } from '@diktat/ai-fabric';
import { z } from 'zod';

const QuestionDraftSchema = z.object({
  prompt: z.string().min(20).max(500),
  choices: z.array(z.string().min(1).max(200)).length(4),
  correct_index: z.number().int().min(0).max(3),
  difficulty: z.number().int().min(1).max(10),
  source_url: z.string().url(),
  source_label: z.string().min(1).max(100),
});
type QuestionDraft = z.infer<typeof QuestionDraftSchema>;

const QuestionBatchSchema = z.object({
  questions: z.array(QuestionDraftSchema).min(1).max(100),
});

const VerifyResultSchema = z.object({
  agrees: z.boolean(),
  confidence: z.number().min(0).max(1),
  // No length cap — `reason` is logged for observability then discarded,
  // never persisted. A cap here only risks a ZodError that silently turns
  // a valid verdict into a rejection (see the verifyOne catch block).
  reason: z.string(),
});

export interface TriviaGenInput {
  readonly category: string;
  readonly count: number;
  /** Inclusive [min, max] range, both 1..10. */
  readonly difficultyBand: readonly [number, number];
}

export interface TriviaGenDeps {
  readonly invoke: typeof fabricInvoke;
  readonly supabase: ServiceClient;
  readonly logger: Logger;
  /** Defaults to globalThis.fetch; injected for tests. */
  readonly fetch?: typeof globalThis.fetch;
  /** Provider availability snapshot. Defaults to all-stable-keys-set. */
  readonly providerEnv?: ProviderEnv;
}

export interface TriviaGenResult {
  readonly generated: number;
  readonly verified: number;
  readonly rejected: number;
  readonly failed: number;
}

const GENERATOR_USD_PER_QUESTION = 0.005;
const VERIFIER_USD_PER_QUESTION = 0.003;
const VERIFY_CONFIDENCE_FLOOR = 0.75;

// Primary-source host allowlist for the generator prompt.
//
// Keep narrow. Anything not on this list has a high chance of failing
// the HEAD liveness gate or the verifier's source-substantiation check
// — the generator has historically wandered off to secondary hosts
// (`supreme.justia.com` instead of the primary `supremecourt.gov`) and
// dead `.gov` subdomains. Listed host tokens must match the URL host
// exactly or as a suffix (`www.` stripped).
export const TRIVIA_SOURCE_HOST_ALLOWLIST: readonly string[] = [
  'congress.gov',
  'constitution.congress.gov',
  'supremecourt.gov',
  'whitehouse.gov',
  'govinfo.gov',
  'fec.gov',
  'census.gov',
  'bls.gov',
  'cbo.gov',
  'gao.gov',
  'crsreports.congress.gov',
  'federalreserve.gov',
  'fred.stlouisfed.org',
  'treasury.gov',
  'justice.gov',
  'state.gov',
  'defense.gov',
  'cdc.gov',
  'nih.gov',
  'ssa.gov',
  'uscourts.gov',
  'oyez.org',
  'ballotpedia.org',
  'opensecrets.org',
  'govtrack.us',
  'c-span.org',
];

// Category-specific precision rules folded into the generator system
// prompt. `defense_budget` is here because of the Phase 3.5 finding —
// the model conflated "requested" / "enacted" / "authorized" figures
// across the same fiscal year and the verifier passed about half of
// them. See CLAUDE.md "Deferred / Known issues · Generator source
// quality".
export const TRIVIA_CATEGORY_PRECISION_RULES: Readonly<Record<string, string>> = {
  defense_budget:
    'For defense_budget: pin each dollar figure to one of {requested, authorized, enacted} AND one fiscal year AND one funding bill (NDAA authorization vs. DoD appropriations). Never ask about "the defense budget" without those qualifiers — the three figures diverge by tens of billions in the same year.',
};

export function buildGeneratorSystemPrompt(
  category: string,
  difficultyBand: readonly [number, number],
): string {
  const [minDiff, maxDiff] = difficultyBand;
  const hostList = TRIVIA_SOURCE_HOST_ALLOWLIST.join(', ');
  const precisionRule = TRIVIA_CATEGORY_PRECISION_RULES[category];
  const precisionLine = precisionRule ? ` ${precisionRule}` : '';
  return (
    `You are a Diktat trivia generator. Produce political-civics trivia questions sourced from primary sources only (no MSM as truth source). ` +
    `Each question must have exactly 4 choices, one correct, difficulty between ${minDiff} and ${maxDiff} on a 1-10 scale. ` +
    `The source_url host MUST be one of this allowlist (exact match, or 'www.' stripped): ${hostList}. ` +
    `Prefer the issuing primary (e.g. supremecourt.gov over secondary mirrors; congress.gov over news summaries). ` +
    `The source must directly substantiate the correct answer at a URL that returns live content today.` +
    precisionLine
  );
}

/**
 * Generate, verify, and persist a batch of trivia questions for one
 * category + difficulty band. Idempotent at the AI level (each call
 * generates fresh drafts) but NOT at the storage level — running this
 * twice with the same input produces two distinct row sets. The seed
 * script handles dedupe via prompt-hash before insert when needed.
 */
export async function runTriviaGen(
  input: TriviaGenInput,
  deps: TriviaGenDeps,
): Promise<TriviaGenResult> {
  const { invoke, supabase, logger } = deps;
  const fetch = deps.fetch ?? globalThis.fetch;
  const providerEnv: ProviderEnv = deps.providerEnv ?? {
    xaiAvailable: false,
    perplexityAvailable: false,
  };

  const projectedGenerator = GENERATOR_USD_PER_QUESTION * input.count;

  logger.info({
    event: 'trivia.gen.start',
    category: input.category,
    count: input.count,
    difficultyBand: input.difficultyBand,
  });

  const generatorSystem = buildGeneratorSystemPrompt(input.category, input.difficultyBand);
  const generatorUser = `Generate exactly ${input.count} trivia questions in the "${input.category}" category. Return JSON matching the schema {"questions":[{"prompt","choices","correct_index","difficulty","source_url","source_label"}]}.`;

  let generated: QuestionDraft[];
  try {
    const result = await invoke({
      task: 'trivia_gen',
      system: generatorSystem,
      user: generatorUser,
      schema: QuestionBatchSchema,
      env: providerEnv,
      projectedUsd: projectedGenerator,
      maxTokens: 4096,
    });
    generated = (result.output as z.infer<typeof QuestionBatchSchema>).questions;
  } catch (err) {
    logger.error({
      event: 'trivia.gen.generator_failed',
      category: input.category,
      message: scrubMessage(err instanceof Error ? err.message : String(err)),
    });
    return { generated: 0, verified: 0, rejected: 0, failed: input.count };
  }

  let verified = 0;
  let rejected = 0;
  let failed = 0;

  for (const draft of generated) {
    const verdict = await verifyOne(draft, {
      invoke,
      providerEnv,
      fetch,
      logger,
    });

    const row: TriviaQuestionInsert = {
      category: input.category,
      prompt: draft.prompt,
      choices: draft.choices,
      correct_index: draft.correct_index,
      difficulty: draft.difficulty,
      source_url: draft.source_url,
      verified: verdict.outcome === 'verified',
      verified_by_user_id: null,
    };

    const { error: insertErr } = (await supabase
      .from('trivia_questions')
      .insert(row)
      .select('id')
      .maybeSingle()) as { error: { message: string } | null };

    if (insertErr) {
      logger.error({
        event: 'trivia.gen.insert_failed',
        category: input.category,
        message: scrubMessage(insertErr.message),
      });
      failed += 1;
      continue;
    }

    if (verdict.outcome === 'verified') verified += 1;
    else rejected += 1;
  }

  logger.info({
    event: 'trivia.gen.done',
    category: input.category,
    generated: generated.length,
    verified,
    rejected,
    failed,
  });

  return { generated: generated.length, verified, rejected, failed };
}

interface TriviaQuestionInsert {
  category: string;
  prompt: string;
  choices: string[];
  correct_index: number;
  difficulty: number;
  source_url: string;
  verified: boolean;
  verified_by_user_id: string | null;
}

interface VerifyOneDeps {
  invoke: typeof fabricInvoke;
  providerEnv: ProviderEnv;
  fetch: typeof globalThis.fetch;
  logger: Logger;
}

interface VerifyVerdict {
  outcome: 'verified' | 'rejected';
  reason:
    | 'ai_consensus'
    | 'ai_disagree'
    | 'low_confidence'
    | 'source_unreachable'
    | 'verifier_error';
}

// HEAD-gate logic + the §8 primary-source whitelist live in
// @diktat/ai-fabric/head-gate so the fact-check orchestrator (PR 4.7)
// shares one implementation with this verifier. trivia-gen retains its
// own log-event names (trivia.gen.head_check / head_skipped_whitelist)
// by surfacing them inside verifyOne.

/**
 * Walk an error's `cause` chain (Diktat errors forward `cause` to the native
 * Error). Returns `'schema_mismatch'` when any link is a Zod or Diktat
 * validation error — the model answered but our schema rejected it — versus
 * `'provider_error'` for transport / API / budget failures. Lets a seed
 * re-run self-validate: zero `schema_mismatch` rejections means the fix held.
 */
function classifyVerifierFailure(err: unknown): 'schema_mismatch' | 'provider_error' {
  let cursor: unknown = err;
  for (let depth = 0; depth < 8 && cursor instanceof Error; depth++) {
    if (cursor.name === 'ZodError') return 'schema_mismatch';
    if ((cursor as { code?: unknown }).code === 'VALIDATION_FAILED') return 'schema_mismatch';
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return 'provider_error';
}

/** Deepest message in the cause chain — the real failure, not the wrapper.
 *  Round-1 security-reviewer HIGH-1 on #146: scrub inside the loop body.
 *  The previous shape scrubbed only the initial err.message and then
 *  overwrote `message` with the raw cursor.message on every iteration,
 *  so any chained error (e.g. a Postgres connection error carrying a
 *  DSN) landed in the returned string unredacted. */
function rootCauseMessage(err: unknown): string {
  let cursor: unknown = err;
  let message = scrubMessage(err instanceof Error ? err.message : String(err));
  for (let depth = 0; depth < 8 && cursor instanceof Error; depth++) {
    message = scrubMessage(cursor.message);
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return message;
}

async function verifyOne(draft: QuestionDraft, deps: VerifyOneDeps): Promise<VerifyVerdict> {
  // 1. HEAD-check the source URL — a *liveness* gate, not a content check.
  //    Many primary-source CDNs (Akamai/WAF) 403 every server-side request
  //    regardless of method or headers, so the gate is status-aware: only a
  //    genuinely-dead signal (404/410, DNS failure, refused, timeout) rejects;
  //    a bot-block on a host that answered is advisory-pass. Whitelisted hosts
  //    skip the probe entirely.
  const headResult = await runSharedHeadCheck(draft.source_url, deps.fetch);
  if (headResult.outcome === 'skipped') {
    deps.logger.info({
      event: 'trivia.gen.head_skipped_whitelist',
      url: headResult.url,
      host: headResult.host,
    });
  } else if (headResult.outcome === 'pass') {
    deps.logger.info({
      event: 'trivia.gen.head_check',
      url: headResult.url,
      host: headResult.host,
      status: headResult.status,
      outcome: 'pass',
    });
  } else {
    deps.logger.warn({
      event: 'trivia.gen.head_check',
      url: headResult.url,
      host: headResult.host,
      status: headResult.status,
      outcome: headResult.outcome,
      ...(headResult.error ? { error: headResult.error } : {}),
    });
  }
  if (headResult.outcome === 'reject') {
    return { outcome: 'rejected', reason: 'source_unreachable' };
  }

  // 2. Verifier model. sourced_factcheck routes to Perplexity Sonar
  //    when available; otherwise Claude Opus with extended thinking.
  //    Both are different families from the Sonnet 4.6 generator.
  const verifierSystem =
    'You are a Diktat fact-checker. Confirm whether the provided claim — derived from a trivia question and its declared correct answer — is fully supported by the cited primary source. Return strict JSON with `agrees` (boolean), `confidence` (0..1), and `reason` (string).';
  const verifierUser = `Question: ${draft.prompt}\nDeclared correct answer (index ${draft.correct_index}): ${draft.choices[draft.correct_index]}\nSource: ${draft.source_url} (${draft.source_label})\n\nDoes the source substantiate that this is the correct answer?`;

  try {
    const result = await deps.invoke({
      task: 'sourced_factcheck',
      system: verifierSystem,
      user: verifierUser,
      schema: VerifyResultSchema,
      env: deps.providerEnv,
      projectedUsd: VERIFIER_USD_PER_QUESTION,
      maxTokens: 1024,
    });
    const verdict = result.output as z.infer<typeof VerifyResultSchema>;
    // Log every verdict's actual reason text + length. A re-run can grep
    // `reasonLength` to confirm reasons now flow past the old 500-char cap,
    // and `agrees: false` here marks a genuine model disagreement (distinct
    // from the schema/transport failures logged in the catch below).
    deps.logger.info({
      event: 'trivia.gen.verifier_verdict',
      url: draft.source_url,
      prompt: draft.prompt,
      agrees: verdict.agrees,
      confidence: verdict.confidence,
      reasonLength: verdict.reason.length,
      reason: verdict.reason,
    });
    if (!verdict.agrees) {
      return { outcome: 'rejected', reason: 'ai_disagree' };
    }
    if (verdict.confidence < VERIFY_CONFIDENCE_FLOOR) {
      return { outcome: 'rejected', reason: 'low_confidence' };
    }
    return { outcome: 'verified', reason: 'ai_consensus' };
  } catch (err) {
    // failureKind splits our-schema-rejected-a-valid-answer (`schema_mismatch`)
    // from a real provider/transport failure (`provider_error`). After the
    // reason-cap removal, `schema_mismatch` rejections should drop to zero.
    const failureKind = classifyVerifierFailure(err);
    deps.logger.warn({
      event: 'trivia.gen.verifier_failed',
      url: draft.source_url,
      failureKind,
      message: scrubMessage(err instanceof Error ? err.message : String(err)),
      detail: rootCauseMessage(err),
    });
    return { outcome: 'rejected', reason: 'verifier_error' };
  }
}

export const __testing = {
  QuestionDraftSchema,
  QuestionBatchSchema,
  VerifyResultSchema,
  VERIFY_CONFIDENCE_FLOOR,
};
