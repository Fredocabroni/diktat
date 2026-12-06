// drop_publish handler — promotes one candidate to today's Drop.
//
// Triggered by the existing drop_due_check pg_cron (PR #25) at 20:00–
// 23:59 ET. The first 20:00 ET tick of the day fires; later ticks no-op
// via the partial-unique idempotency index on (job_type, idempotency_key).
//
// Fail-open posture (compliance batch, 2026-10-22). The two AI calls on
// the Drop path — drop_headline_rewrite and topic_fact_explainer — are
// each wrapped in a safe fallback: any thrown error (provider credit
// exhaustion, 4xx, 5xx, routing/budget error, schema parse failure)
// returns empty / null and the main handler proceeds. The Drop ships
// with:
//   - rewrite failed → finalHeadline = source.title verbatim (news_topics
//     row carries this; headline_rewritten:false in the stamp payload).
//   - explainer failed → news_topics.fact_explainer = null; the Drop UI
//     omits the "What this means" section.
// Nothing on the Drop path dead-letters when AI is unavailable; the row
// INSERT still happens with raw source values. Each failure fires its
// own 60-min deduped Telegram alert, and when BOTH fail together the
// handler emits a single structured drop_publish.ai_fail_open event the
// operator can grep for. Tests cover: no deps.invoke, rewrite throws,
// explainer throws, both throw (credit-exhausted).
//
// PR C changes (2026-10-14):
//   - Candidate list now sourced from the SECURITY DEFINER RPC
//     `pick_drop_eligible_candidates` (migration 20261019000000), which
//     enforces S3 outlet-balance in SQL: reputable-tier candidates only
//     pass when their GDELT cluster has >=2 distinct hosts from >=2
//     distinct outlet_groups AND >=1 news-type outlet AND the cluster
//     has not already been Drop-published.
//   - Reputable-tier candidates have their news-type article text
//     fetched via `fetchFirstReadable(pickTextSources(cluster.outlets,
//     best_news_url, best_news_host))`. The fetched URL becomes
//     `primary_source_url`; the fetched title + description feed the
//     headline rewrite and fact explainer. If no readable text is found
//     for a reputable candidate, the handler walks to the next eligible
//     candidate — "nothing readable = next eligible candidate".
//   - Commentary mentions can appear in a cluster's outlet set (they
//     count toward the 2-host / 2-group spread) but are NEVER the Drop
//     link — `pickTextSources` already drops commentary outlets.
//   - Primary / direct candidates publish unchanged (their source_url
//     IS the primary document; no cluster lookup, no fetch).
//   - After a reputable Drop lands, `stamp_cluster_drop_published` RPC
//     stamps the cluster so it cannot be Dropped again.
//
// Pipeline order (updated):
//   1. Fetch eligible candidates via pick_drop_eligible_candidates RPC.
//   2. Compute the blocked-cluster set: every dedup_cluster_id stamped
//      on a news_topics row where is_drop=true AND drop_at >= now - 2d.
//   3. Walk ranked candidates. For each unblocked candidate:
//        - primary/direct: use as-is → publish and done.
//        - reputable: load cluster outlets, pickTextSources,
//          fetchFirstReadable; if a news-type outlet yields readable
//          text, use it → publish and done. If no readable text,
//          continue to next candidate.
//   4. If no candidate yielded a publishable Drop AND some candidates
//      were blocked (block-exhaustion edge), make a second pass that
//      ignores the blocked set — the §5 "never skip a day" contract.
//   5. If both passes fail, stamp `no_candidates: true`.
//   6. LLM rewrite + fact explainer feed on the fetched text (reputable)
//      or candidate source_title (primary/direct).
//   7. Insert the chosen candidate as a news_topics row.
//   8. Enqueue auto-fact-check (gated by FACT_CHECK_ENABLED).
//   9. For reputable Drops: stamp the GDELT cluster via
//      stamp_cluster_drop_published RPC.
//   10. Mark every candidate in the chosen cluster as selected_at=now().

import { createHash } from 'crypto';

import { escapeHtml, scrubMessage } from '@diktat/shared/alerts';
import { leanToGroup, lookupOutlet, type OutletGroup } from '@diktat/shared/news-outlets';

import {
  DROP_HEADLINE_REWRITE_SYSTEM_PROMPT,
  TOPIC_FACT_EXPLAINER_SYSTEM_PROMPT,
  buildDropHeadlineUserPrompt,
  buildTopicFactExplainerUserPrompt,
} from '@diktat/ai-fabric';
import { z } from 'zod';

import type { JobHandler } from './scheduler.js';
import {
  fetchFirstReadable,
  pickTextSources,
  type DropTextSource,
  type GdeltClusterOutletRow,
} from './drop-source-text-fetch.js';

type EvidenceTier = 'primary' | 'direct' | 'reputable';
type OutletType = 'news' | 'commentary' | null;

interface ActiveCandidate {
  id: string;
  source_provider: string;
  source_category: string;
  source_title: string;
  source_url: string;
  source_host: string;
  source_published_at: string | null;
  summary: string | null;
  dedup_cluster_id: string;
  rank_score: number;
  // PR C — added so the handler can enforce S3 at Drop time.
  evidence_tier: EvidenceTier;
  outlet_type: OutletType;
  global_event_id: string | null;
}

interface DropOutcome {
  readonly chosen_candidate_id: string;
  readonly chosen_cluster_id: string;
  readonly chosen_score: number;
  readonly runner_up_cluster_id: string | null;
  readonly runner_up_score: number | null;
  readonly score_ratio: number | null;
  readonly curation_mode: 'auto_dominant' | 'auto_fallback_no_channel';
  readonly block_exhausted: boolean;
  readonly news_topic_id: string;
  readonly headline_rewritten: boolean;
  readonly fact_check_enqueued: boolean;
  // PR C — new fields.
  readonly evidence_tier: EvidenceTier;
  readonly text_fetched: boolean;
  readonly fetched_host: string | null;
  readonly cluster_stamped: boolean;
  readonly pick_source: 'operator' | 'skip' | 'heat' | 'walker';
}

/** Structured-output contract for the LLM rewrite. Empty strings are
 *  ALLOWED per the drop-headline.ts prompt — "empty output preferred
 *  to a slanted rewrite." The handler falls back to the fetched title
 *  (reputable) or source_title (primary/direct) verbatim when headline
 *  is empty.
 *
 *  Headline + summary regex bars angle brackets and embedded URLs at
 *  the schema layer (defense in depth against a hostile feed prompt-
 *  injecting URL-shaped content into the Drop headline; security-
 *  reviewer ask, 2026-06-16). */
const SAFE_TEXT_RE = /^[^<>]*$/;
const DropHeadlineRewriteSchema = z.object({
  headline: z
    .string()
    .max(100, 'Headline exceeds 100-char cap.')
    .regex(SAFE_TEXT_RE, 'Headline may not contain angle brackets.')
    .refine((s) => !/https?:\/\//i.test(s), {
      message: 'Headline may not embed a URL.',
    }),
  summary: z
    .string()
    .max(400, 'Summary exceeds 400 chars.')
    .regex(SAFE_TEXT_RE, 'Summary may not contain angle brackets.'),
  claim: z.string().max(500, 'Claim exceeds 500 chars.'),
  // §12-§15 debate payload. Every field is empty-string OR a shape-valid
  // non-empty value; the "all four empty together" contract lives at the
  // worker layer (`isDebatePayloadPartial`), not in Zod — it's a cross-
  // field rule the per-field refines cannot express.
  debate_question: z
    .string()
    .max(100, 'debate_question exceeds 100 chars.')
    .regex(SAFE_TEXT_RE, 'debate_question may not contain angle brackets.')
    .refine((s) => s === '' || (s.length >= 10 && s.endsWith('?')), {
      message: 'debate_question must be empty or 10-100 chars ending with "?"',
    }),
  debate_context: z
    .string()
    .max(160, 'debate_context exceeds 160 chars.')
    .regex(SAFE_TEXT_RE, 'debate_context may not contain angle brackets.')
    .refine((s) => s === '' || s.length >= 10, {
      message: 'debate_context must be empty or at least 10 chars.',
    }),
  debate_for_short: z
    .string()
    .max(240, 'debate_for_short exceeds 240 chars.')
    .regex(SAFE_TEXT_RE, 'debate_for_short may not contain angle brackets.'),
  debate_against_short: z
    .string()
    .max(240, 'debate_against_short exceeds 240 chars.')
    .regex(SAFE_TEXT_RE, 'debate_against_short may not contain angle brackets.'),
});
type DropHeadlineRewriteOutput = z.infer<typeof DropHeadlineRewriteSchema>;

const MAX_SHORT_WORDS = 20;

/** Normalize curly/smart quotes to ASCII so the verbatim-quote check is
 *  not fooled by stylistic quote substitution between the model output
 *  and the source text. */
function normalizeQuoteChars(s: string): string {
  return s.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
}

/** Count whitespace-separated words. Empty / whitespace-only → 0. */
function countWords(s: string): number {
  const trimmed = s.trim();
  if (trimmed.length === 0) return 0;
  return trimmed.split(/\s+/).length;
}

/** Truncate at a word boundary; preserves exactly `maxWords` whitespace-
 *  separated tokens. No ellipsis — the model's attribution clause reads
 *  cleanly if we clip at a word. */
function truncateToWords(s: string, maxWords: number): string {
  const words = s.trim().split(/\s+/);
  if (words.length <= maxWords) return s.trim();
  return words.slice(0, maxWords).join(' ');
}

/** Every substring inside paired ASCII quotes (" or ') that is 3+ chars
 *  long must appear verbatim in `sourceText`. Pairs are matched lazily,
 *  so a short with multiple quoted fragments is checked fragment-by-
 *  fragment. Curly quotes are normalized to ASCII in both inputs before
 *  the check. Short-under-3-char quoted fragments (likely stylistic
 *  single letters) are ignored. */
function allQuotesVerbatim(short: string, sourceText: string): boolean {
  const normShort = normalizeQuoteChars(short);
  const normSource = normalizeQuoteChars(sourceText);
  const matches = [...normShort.matchAll(/["']([^"'\n]{3,})["']/g)];
  for (const m of matches) {
    if (!normSource.includes(m[1]!)) return false;
  }
  return true;
}

/** True iff debate_question is non-empty AND any of the other three
 *  debate fields are empty — a half-filled debate payload is a prompt-
 *  contract violation per §15 "all four empty together". */
function isDebatePayloadPartial(r: DropHeadlineRewriteOutput): boolean {
  if (r.debate_question === '') return false;
  return (
    r.debate_context.length === 0 ||
    r.debate_for_short.length === 0 ||
    r.debate_against_short.length === 0
  );
}

/** §14 PARITY — each side must state a concrete reason, with the shorter
 *  side's character length at least `SIDE_PARITY_MIN_RATIO` of the longer.
 *  Catches "Likud argues …" (18 words) opposite "supporters disagree" (2
 *  words) — a one-sided debate dressed up as two. Trim first so trailing
 *  whitespace doesn't inflate a stub. Empty strings are caught upstream by
 *  `isDebatePayloadPartial`; this check only runs when both are non-empty. */
const SIDE_PARITY_MIN_RATIO = 0.7;
function sidesBalanced(r: DropHeadlineRewriteOutput): boolean {
  const forLen = r.debate_for_short.trim().length;
  const againstLen = r.debate_against_short.trim().length;
  if (forLen === 0 || againstLen === 0) return false;
  const min = Math.min(forLen, againstLen);
  const max = Math.max(forLen, againstLen);
  return min / max >= SIDE_PARITY_MIN_RATIO;
}

/** §16 STALENESS — the context describes an event already decided AND the
 *  question lacks a forward reference. Two narrow regexes, both tuned to
 *  err toward false negatives (don't over-reject): the SETTLED pattern
 *  requires an explicit past-tense outcome verb or an "already" marker;
 *  the FORWARD pattern accepts any next-step marker in the question. A
 *  question about what comes next after a decided event is fresh; a
 *  question re-litigating the decided thing is stale. */
const SETTLED_CONTEXT_RE =
  /\b(?:was|were|has been|have been|had been)\s+(?:held|voted|passed|approved|confirmed|rejected|defeated|enacted|signed|certified|elected|convicted|acquitted|sentenced|ruled|decided|survived)\b|\balready\b|\byesterday\b|\b(?:survived|conceded)\s+(?:the|a|its|his|her|their)\b|\b(?:passed|confirmed|rejected|certified|approved|defeated|ruled)\s+\d/i;
const FORWARD_QUESTION_RE =
  /\b(?:now|next|future|after|going\s+forward|then|continue|soon|following|subsequently|further|step)\b/i;
function isStaleQuestion(r: DropHeadlineRewriteOutput): boolean {
  if (r.debate_question === '' || r.debate_context === '') return false;
  if (!SETTLED_CONTEXT_RE.test(r.debate_context)) return false;
  if (FORWARD_QUESTION_RE.test(r.debate_question)) return false;
  return true;
}

/** Structured-output contract for the topic_fact_explainer task (A4).
 *  All four fields may be empty / null — "empty output preferred to a
 *  slanted explainer" per packages/ai-fabric/src/prompts/fact-explainer.ts
 *  rule 10. The handler persists null when the explainer isn't neutral-
 *  able, and the UI falls through to the raw primary_source_url link.
 *
 *  Posture steers UI copy:
 *    - 'contested'   → render both for_summary + against_summary
 *    - 'single_sided'→ render for_summary; against_summary must be empty
 *    - 'empirical'   → same as single_sided (false-balance guard) */
const FactExplainerPostureSchema = z.enum(['contested', 'single_sided', 'empirical']);
const FactExplainerSchema = z.object({
  for_summary: z.string().max(1000, 'for_summary exceeds 1000 chars.'),
  against_summary: z.string().max(1000, 'against_summary exceeds 1000 chars.'),
  // Scheme-constrained: empty OR https:// — never javascript:, data:, or
  // http: (security-reviewer PR #198 HIGH #2 — stored XSS vector when
  // DropCard renders this inside an anchor). The empty branch covers the
  // "could not neutralize" escape hatch.
  //
  // Also require a minimum length of 11 so the scheme-only string
  // `https://` (8 chars, no host) is rejected — it satisfies the prefix
  // check but is an integrity defect, not XSS (security-reviewer PR
  // #199 round 2 L1). 11 covers `https://a.b` and anything shorter
  // cannot be a valid primary source.
  source_url: z
    .string()
    .max(2000, 'source_url exceeds 2000 chars.')
    .refine((v) => v === '' || (v.startsWith('https://') && v.length >= 11), {
      message: 'source_url must be empty or a valid https:// URL (min length 11)',
    }),
  posture: FactExplainerPostureSchema,
});
type FactExplainerOutput = z.infer<typeof FactExplainerSchema>;

/** Projected USD cost for one drop_headline_rewrite call. Sonnet 4.6
 *  pricing × short input + short output ≈ $0.002. The cost ledger
 *  asserts under this projection before invoking; failures stamp the
 *  real spend per the ai-fabric contract. */
const REWRITE_PROJECTED_USD = 0.005;

/** Projected USD cost for one topic_fact_explainer call. Sonnet 4.6 +
 *  slightly longer output than headline rewrite (two paragraphs vs. a
 *  headline+summary+claim). ~$0.004. */
const EXPLAINER_PROJECTED_USD = 0.005;

/** How far back the cluster-block lookup reaches. 2 days back + today
 *  = the 3-consecutive-day window from the founder spec ("today + next 2
 *  days excluded"). */
const CLUSTER_BLOCK_DAYS = 2;

/** Confidence threshold for auto_dominant: chosen.score must exceed
 *  this multiple of the runner-up's score. */
const DOMINANCE_RATIO = 2.0;

/** PR C: max news-type URLs tried per reputable candidate before
 *  moving on to the next candidate. Matches the operator spec in
 *  drop-source-text-fetch.ts L204-206. */
const PER_CANDIDATE_TEXT_FETCH_ATTEMPTS = 3;

function aiErrorDigest(err: unknown): string {
  if (err instanceof z.ZodError) {
    return err.issues.map((i) => `${i.code}:${i.path.join('.') || '<root>'}`).join(', ');
  }
  return scrubMessage(err instanceof Error ? err.message : String(err));
}

// Match the sanitize-field pattern from fact-explainer.ts / drop-
// headline.ts verbatim: same codepoint coverage AND the same
// `new RegExp(string)` form so Prettier can't collapse the \uXXXX
// escapes into literal invisible characters inside the regex literal.

const CLAIM_STRIP_CONTROL_PATTERN =
  '[\\u0000-\\u001F\\u007F-\\u009F\\u200B-\\u200F\\u2028\\u2029\\u202A-\\u202E\\u2066-\\u2069\\uFEFF]';
const CLAIM_STRIP_CONTROL_RE = new RegExp(CLAIM_STRIP_CONTROL_PATTERN, 'g');
const CLAIM_STRIP_TAG_BLOCK_RE = new RegExp('[\\uDB40][\\uDC00-\\uDC7F]', 'g');

function sanitizeClaimContextField(raw: string): string {
  const stripControl = raw.replace(CLAIM_STRIP_CONTROL_RE, ' ');
  const stripTags = stripControl.replace(CLAIM_STRIP_TAG_BLOCK_RE, ' ');
  return stripTags.replace(/\s+/g, ' ').trim().slice(0, 2000);
}

// ---------------------------------------------------------------------------
// Pure selection logic — exposed for testing.
// ---------------------------------------------------------------------------

/**
 * Pick the chosen candidate + runner-up from a ranked candidate pool,
 * honoring the cluster-block set. Returns null if the pool is empty.
 *
 * blockExhausted=true when every candidate is in a blocked cluster
 * (the §5 "never skip a day" path); the chosen candidate is then the
 * absolute top.
 */
export function selectDropFromPool(opts: {
  candidates: ReadonlyArray<ActiveCandidate>;
  blockedClusters: ReadonlySet<string>;
}): {
  chosen: ActiveCandidate;
  runnerUp: ActiveCandidate | null;
  blockExhausted: boolean;
} | null {
  if (opts.candidates.length === 0) return null;
  const ranked = [...opts.candidates].sort((a, b) => b.rank_score - a.rank_score);

  let chosen: ActiveCandidate | undefined;
  for (const c of ranked) {
    if (!opts.blockedClusters.has(c.dedup_cluster_id)) {
      chosen = c;
      break;
    }
  }
  let blockExhausted = false;
  if (!chosen) {
    chosen = ranked[0]!;
    blockExhausted = true;
  }

  const runnerUp = ranked.find((c) => c.dedup_cluster_id !== chosen!.dedup_cluster_id) ?? null;

  return { chosen, runnerUp, blockExhausted };
}

/**
 * Apply the confidence threshold to decide curation_mode.
 */
export function decideCurationMode(opts: {
  chosenScore: number;
  runnerUpScore: number | null;
}): 'auto_dominant' | 'auto_fallback_no_channel' {
  if (opts.runnerUpScore === null || opts.runnerUpScore === 0) return 'auto_dominant';
  return opts.chosenScore > DOMINANCE_RATIO * opts.runnerUpScore
    ? 'auto_dominant'
    : 'auto_fallback_no_channel';
}

/** Today's 20:00 ET as ISO timestamp. */
export function todayDropAtEt(now: Date): string {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(now);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '';
  const isoLocalEt = `${get('year')}-${get('month')}-${get('day')}T20:00:00`;
  const etOffsetMs = etOffsetMsAt(isoLocalEt);
  const utcMs = Date.parse(`${isoLocalEt}Z`) - etOffsetMs;
  return new Date(utcMs).toISOString();
}

function etOffsetMsAt(etWallClockIso: string): number {
  const utcAsIfEt = new Date(`${etWallClockIso}Z`);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(utcAsIfEt);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '';
  let hour = get('hour');
  if (hour === '24') hour = '00';
  const reflected = Date.parse(
    `${get('year')}-${get('month')}-${get('day')}T${hour}:${get('minute')}:${get('second')}Z`,
  );
  return reflected - utcAsIfEt.getTime();
}

// ---------------------------------------------------------------------------
// PR C — picked-source normalization. Primary/direct uses the candidate's
// own URL + title/summary. Reputable uses the fetched news-type outlet's
// URL + og:title + og:description.
// ---------------------------------------------------------------------------

interface PickedSource {
  /** The URL that will be stamped as `news_topics.primary_source_url`. */
  readonly url: string;
  /** The host for the picked URL (used in logging + telemetry). */
  readonly host: string;
  /** The title that feeds the headline rewrite + fact explainer. */
  readonly title: string;
  /** The description/summary input to the rewrite + fact explainer. */
  readonly summary: string | null;
  /** True iff the URL came from a GDELT cluster news-type outlet
   *  (reputable path), false if it's the candidate's own source_url
   *  (primary/direct path). */
  readonly fromClusterOutletFetch: boolean;
  /** Other allowlisted news-type outlet URLs from the same cluster
   *  (reputable path only; primary/direct returns []). Stamped into
   *  `news_topics.additional_sources` and rendered by /peek + the Drop
   *  card so one Drop can show every outlet that satisfied the S3
   *  invariant — not just NPR. */
  readonly additionalSources: readonly string[];
}

function pickedFromCandidate(c: ActiveCandidate): PickedSource {
  return {
    url: c.source_url,
    host: c.source_host,
    title: c.source_title,
    summary: c.summary,
    fromClusterOutletFetch: false,
    additionalSources: [],
  };
}

function pickedFromText(text: DropTextSource, additionalSources: readonly string[]): PickedSource {
  return {
    url: text.url,
    host: text.host,
    title: text.title,
    summary: text.description,
    fromClusterOutletFetch: true,
    additionalSources,
  };
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export const dropPublishHandler: JobHandler = async (row, deps) => {
  const now = new Date();
  const heatEnabled = process.env.HEAT_ENABLED === 'true';
  const etDropDate = etDateYMD(now);

  // (1) Fetch Drop-eligible candidates via the SECURITY DEFINER RPC
  //     that enforces S3 (migration 20261019000000).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: candData, error: candErr } = (await (deps.supabase as any).rpc(
    'pick_drop_eligible_candidates',
    {},
  )) as { data: ActiveCandidate[] | null; error: { message: string } | null };
  if (candErr) throw new Error(`drop_publish: fetch candidates: ${scrubMessage(candErr.message)}`);
  const candidates = candData ?? [];

  // (2) Blocked clusters from the last 3 days of Drops. Loaded up
  //     front — the walker fallback needs this; operator-pick and
  //     heat-top branches intentionally bypass the block set
  //     (operator pick is authoritative; heat-top is a single pick
  //     and runs only when operator did not act).
  const blockCutoff = new Date(now.getTime() - CLUSTER_BLOCK_DAYS * 86_400_000).toISOString();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: blockedData, error: blockedErr } = (await (deps.supabase as any)
    .from('news_topics')
    .select('dedup_cluster_id')
    .eq('is_drop', true)
    .gte('drop_at', blockCutoff)
    .not('dedup_cluster_id', 'is', null)) as {
    data: { dedup_cluster_id: string }[] | null;
    error: { message: string } | null;
  };
  if (blockedErr)
    throw new Error(`drop_publish: fetch blocked clusters: ${scrubMessage(blockedErr.message)}`);
  const blockedClusters = new Set((blockedData ?? []).map((r) => r.dedup_cluster_id));

  // (2.5) HEAT_ENABLED branch — operator-driven Drop. Reads the
  //       drop_shadow_log row for today's ET date (written by the
  //       21:00 UTC generator; operator picks via Telegram buttons
  //       between then and 20:00 ET). If operator_skipped=true we
  //       no-Drop the day. If operator_pick_candidate_id is a top-5
  //       pick that passes sourcing, that's the Drop. Otherwise
  //       fall through to heat-top → walker.
  let picked: WalkResult | null = null;
  let pickSource: 'operator' | 'skip' | 'heat' | 'walker' = 'walker';
  if (heatEnabled) {
    const shadow = await loadShadowRow(deps, etDropDate);
    if (shadow?.operator_skipped) {
      await recordPickSource(deps, etDropDate, 'skip');
      await stampPayload(deps, row.id, {
        ...row.payload,
        pick_source: 'skip',
        no_drop: true,
        reason: 'operator_skipped',
      });
      deps.logger.info({
        event: 'drop_publish.operator_skip',
        jobId: row.id,
        drop_date: etDropDate,
      });
      return;
    }
    const operatorCandidateId = isTopFiveOperatorPick(shadow)
      ? shadow!.operator_pick_candidate_id
      : null;
    if (operatorCandidateId) {
      const match = candidates.find((c) => c.id === operatorCandidateId);
      if (!match) {
        void deps.alerter?.alert(
          'error',
          "drop_publish operator pick isn't debatable",
          `candidate=${escapeHtml(operatorCandidateId ?? '')} reason=not in eligible set`,
          { dedupKey: 'drop:operator_pick_failed:eligibility', dedupTtlMs: 60 * 60_000 },
        );
        deps.logger.warn({
          event: 'drop_publish.operator_pick_sourcing_failed',
          candidateId: operatorCandidateId,
          reason: 'not_in_eligible_set',
        });
      } else {
        const attempt = await tryPublishCandidate(deps, match);
        if (attempt.kind === 'ok') {
          const runnerUp =
            candidates.find((c) => c.dedup_cluster_id !== match.dedup_cluster_id) ?? null;
          picked = {
            chosen: match,
            runnerUp,
            blockExhausted: false,
            source: attempt.source!,
            rewrite: attempt.rewrite!,
          };
          pickSource = 'operator';
        } else {
          const reason = attempt.reason!;
          logCandidateSkip(deps, match, reason);
          void deps.alerter?.alert(
            'error',
            "drop_publish operator pick isn't debatable",
            `candidate=${escapeHtml(operatorCandidateId ?? '')} reason=${reason} — ${humanCandidateSkipReason(reason)}`,
            { dedupKey: `drop:operator_pick_failed:${reason}`, dedupTtlMs: 60 * 60_000 },
          );
          deps.logger.warn({
            event: 'drop_publish.operator_pick_sourcing_failed',
            candidateId: operatorCandidateId,
            reason,
          });
        }
      }
    }
    // Heat top-1 fallback (no pick, or pick failed sourcing).
    if (!picked && candidates.length > 0) {
      const heatTop = await pickHeatTopCandidate(deps, candidates);
      if (heatTop) {
        const attempt = await tryPublishCandidate(deps, heatTop);
        if (attempt.kind === 'ok') {
          const runnerUp =
            candidates.find((c) => c.dedup_cluster_id !== heatTop.dedup_cluster_id) ?? null;
          picked = {
            chosen: heatTop,
            runnerUp,
            blockExhausted: false,
            source: attempt.source!,
            rewrite: attempt.rewrite!,
          };
          pickSource = 'heat';
        } else {
          logCandidateSkip(deps, heatTop, attempt.reason!);
          deps.logger.info({
            event: 'drop_publish.heat_top_sourcing_failed',
            candidateId: heatTop.id,
            reason: attempt.reason,
          });
        }
      }
    }
  }

  if (candidates.length === 0 && !picked) {
    if (heatEnabled) await recordPickSource(deps, etDropDate, 'walker');
    await stampPayload(deps, row.id, { ...row.payload, no_candidates: true });
    deps.logger.warn({ event: 'drop_publish.no_candidates', jobId: row.id });
    return;
  }

  // (3) Walker fallback. Walk ranked candidates, honoring the blocked
  //     set. Reputable candidates must yield readable news-type outlet
  //     text; if none, skip to next. On full exhaustion of the unblocked
  //     pool, pass B tries the entire pool regardless of block state
  //     (§5 "never skip a day").
  if (!picked) {
    const walkResult = await walkCandidates(deps, candidates, blockedClusters, false);
    picked = walkResult ?? (await walkCandidates(deps, candidates, blockedClusters, true));
    pickSource = 'walker';
  }

  if (!picked) {
    if (heatEnabled) await recordPickSource(deps, etDropDate, 'walker');
    await stampPayload(deps, row.id, { ...row.payload, no_candidates: true });
    deps.logger.warn({ event: 'drop_publish.no_eligible_candidate', jobId: row.id });
    return;
  }

  const { chosen, runnerUp, blockExhausted, source, rewrite } = picked;
  const curationMode = decideCurationMode({
    chosenScore: chosen.rank_score,
    runnerUpScore: runnerUp ? runnerUp.rank_score : null,
  });

  // (6b) Fact explainer (A4). The LLM rewrite ran inside
  //      tryPublishCandidate as part of the §12-§14 debate gate; the
  //      chosen candidate's accepted rewrite is `picked.rewrite`.
  const factExplainer = await generateFactExplainerSafely(deps, chosen, source);

  // (7) Promote to news_topics. primary_source_url is the picked source
  //     URL — fetched news-type outlet for reputable, candidate.source_url
  //     for primary/direct.
  const dropAt = todayDropAtEt(now);
  const slug = await generateSlug(deps, chosen, now);
  const finalHeadline = rewrite.headline.length > 0 ? rewrite.headline : source.title;
  const finalSummary = rewrite.summary.length > 0 ? rewrite.summary : source.summary;

  // Fail-open telemetry. The two AI calls above are each wrapped in a
  // safe fallback (rewrite → empty, explainer → null), so the Drop
  // publishes regardless of provider state. When BOTH came back
  // unusable, surface a single structured event the operator can
  // grep for ("Drop shipped on raw source title tonight because AI
  // was unavailable") — distinct from the per-task rewrite_failed /
  // fact_explainer_failed alerts, which fire on EACH task's failure
  // and dedup per-task. This event is observational only; it does
  // not alert.
  const headlineFromAi = rewrite.headline.length > 0;
  const explainerFromAi = factExplainer !== null;
  if (!headlineFromAi && !explainerFromAi) {
    deps.logger.warn({
      event: 'drop_publish.ai_fail_open',
      jobId: row.id,
      candidateId: chosen.id,
      slug,
      sourceHost: source.host,
      note: 'both drop_headline_rewrite + topic_fact_explainer unavailable; Drop shipped on raw source title',
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: topicData, error: topicErr } = (await (deps.supabase as any)
    .from('news_topics')
    .insert({
      slug,
      headline: finalHeadline,
      source_title: chosen.source_title,
      summary: finalSummary,
      primary_source_url: source.url,
      category: chosen.source_category,
      published_at: chosen.source_published_at,
      drop_at: dropAt,
      is_drop: true,
      is_block_exhausted: blockExhausted,
      dedup_cluster_id: chosen.dedup_cluster_id,
      curation_mode: curationMode,
      additional_sources: source.additionalSources,
      fact_explainer: factExplainer,
      fact_explainer_generated_at: factExplainer === null ? null : now.toISOString(),
      debate_question: rewrite.debate_question.length > 0 ? rewrite.debate_question : null,
      debate_context: rewrite.debate_context.length > 0 ? rewrite.debate_context : null,
      debate_for_short: rewrite.debate_for_short.length > 0 ? rewrite.debate_for_short : null,
      debate_against_short:
        rewrite.debate_against_short.length > 0 ? rewrite.debate_against_short : null,
    })
    .select('id')
    .single()) as { data: { id: string } | null; error: { message: string } | null };
  if (topicErr || !topicData) {
    throw new Error(
      `drop_publish: insert news_topics: ${scrubMessage(topicErr?.message ?? 'no row')}`,
    );
  }

  // (8) Auto-fact-check enqueue.
  let factCheckEnqueued = false;
  const factCheckEnabled = process.env.FACT_CHECK_ENABLED === 'true';
  if (rewrite.claim.length > 0 && factCheckEnabled) {
    const claimContext = `${sanitizeClaimContextField(source.title)}\n${sanitizeClaimContextField(source.url)}`;
    factCheckEnqueued = await enqueueDropFactCheck(deps, {
      claimText: rewrite.claim,
      claimContext,
      refId: topicData.id,
      now,
    });
  } else if (rewrite.claim.length > 0 && !factCheckEnabled) {
    deps.logger.info({
      event: 'drop_publish.fact_check_gated_off',
      news_topic_id: topicData.id,
      reason: 'FACT_CHECK_ENABLED !== true',
    });
  }

  // (9) PR C: stamp the GDELT cluster so it can't be Dropped again. Only
  //     reputable candidates carry a global_event_id; primary/direct skip.
  let clusterStamped = false;
  if (chosen.evidence_tier === 'reputable' && chosen.global_event_id) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: stampedData, error: stampErr } = (await (deps.supabase as any).rpc(
      'stamp_cluster_drop_published',
      { p_global_event_id: chosen.global_event_id, p_at: now.toISOString() },
    )) as { data: boolean | null; error: { message: string } | null };
    if (stampErr) {
      deps.logger.warn({
        event: 'drop_publish.cluster_stamp_failed',
        global_event_id: chosen.global_event_id,
        message: scrubMessage(stampErr.message),
      });
      // Non-fatal: news_topics was already inserted. A missed stamp risks
      // re-pick of the same cluster next tick; the follow-up read gate on
      // drop_published_at is a defense, not a sole guarantee.
    } else {
      clusterStamped = stampedData === true;
    }
  }

  // (10) Mark every candidate in the chosen cluster as selected_at=now.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: markErr } = (await (deps.supabase as any)
    .from('news_topics_candidates')
    .update({ selected_at: now.toISOString() })
    .eq('dedup_cluster_id', chosen.dedup_cluster_id)
    .is('selected_at', null)) as { error: { message: string } | null };
  if (markErr) {
    deps.logger.warn({
      event: 'drop_publish.mark_selected_failed',
      message: scrubMessage(markErr.message),
    });
  }

  const outcome: DropOutcome = {
    chosen_candidate_id: chosen.id,
    chosen_cluster_id: chosen.dedup_cluster_id,
    chosen_score: chosen.rank_score,
    runner_up_cluster_id: runnerUp?.dedup_cluster_id ?? null,
    runner_up_score: runnerUp?.rank_score ?? null,
    score_ratio:
      runnerUp && runnerUp.rank_score > 0 ? chosen.rank_score / runnerUp.rank_score : null,
    curation_mode: curationMode,
    block_exhausted: blockExhausted,
    news_topic_id: topicData.id,
    headline_rewritten: rewrite.headline.length > 0,
    fact_check_enqueued: factCheckEnqueued,
    evidence_tier: chosen.evidence_tier,
    text_fetched: source.fromClusterOutletFetch,
    fetched_host: source.fromClusterOutletFetch ? source.host : null,
    cluster_stamped: clusterStamped,
    pick_source: pickSource,
  };
  if (heatEnabled) await recordPickSource(deps, etDropDate, pickSource);
  await stampPayload(deps, row.id, { ...row.payload, outcome });

  deps.logger.info({
    event: 'drop_publish.complete',
    jobId: row.id,
    ...outcome,
  });
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** YYYY-MM-DD in America/New_York — matches the digest handlers so
 *  the drop_shadow_log row the operator reviews at 17:00 ET keys to
 *  the same row drop_publish reads at 20:00 ET. */
function etDateYMD(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

interface ShadowRow {
  readonly drop_date: string;
  readonly operator_pick_candidate_id: string | null;
  readonly operator_picked_at: string | null;
  readonly operator_notes: string | null;
  readonly operator_skipped: boolean;
}

/** Load the drop_shadow_log row for today's ET Drop. Missing row =
 *  null (digest did not run, or HEAT_SHADOW_ENABLED=false). */
async function loadShadowRow(
  deps: Parameters<JobHandler>[1],
  dropDate: string,
): Promise<ShadowRow | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = (await (deps.supabase as any)
    .from('drop_shadow_log')
    .select(
      'drop_date, operator_pick_candidate_id, operator_picked_at, operator_notes, operator_skipped',
    )
    .eq('drop_date', dropDate)
    .maybeSingle()) as { data: ShadowRow | null; error: { message: string } | null };
  if (error) {
    deps.logger.warn({
      event: 'drop_publish.shadow_load_failed',
      message: scrubMessage(error.message),
    });
    return null;
  }
  return data;
}

/** True iff the shadow row carries a top-5-candidate operator pick
 *  for today (not a legacy "actual-Drop feedback" pick, which has
 *  no meaning for tonight's upcoming Drop). */
function isTopFiveOperatorPick(shadow: ShadowRow | null): boolean {
  if (!shadow) return false;
  if (!shadow.operator_pick_candidate_id) return false;
  if (!shadow.operator_picked_at) return false;
  const notes = shadow.operator_notes ?? '';
  return notes.startsWith('telegram: top5_candidate');
}

/** Pick the eligible candidate with the highest heat_score. Returns
 *  null if no candidate has a scored heat_score, or on DB error. */
async function pickHeatTopCandidate(
  deps: Parameters<JobHandler>[1],
  eligible: ReadonlyArray<ActiveCandidate>,
): Promise<ActiveCandidate | null> {
  if (eligible.length === 0) return null;
  const ids = eligible.map((c) => c.id);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = (await (deps.supabase as any)
    .from('news_topics_candidates')
    .select('id, heat_score')
    .in('id', ids)
    .not('heat_score', 'is', null)
    .order('heat_score', { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle()) as {
    data: { id: string; heat_score: number | null } | null;
    error: { message: string } | null;
  };
  if (error) {
    deps.logger.warn({
      event: 'drop_publish.heat_top_load_failed',
      message: scrubMessage(error.message),
    });
    return null;
  }
  if (!data) return null;
  return eligible.find((c) => c.id === data.id) ?? null;
}

async function recordPickSource(
  deps: Parameters<JobHandler>[1],
  dropDate: string,
  source: 'operator' | 'skip' | 'heat' | 'walker',
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = (await (deps.supabase as any).rpc('record_drop_pick_source', {
    p_drop_date: dropDate,
    p_pick_source: source,
  })) as { error: { message: string } | null };
  if (error) {
    deps.logger.warn({
      event: 'drop_publish.record_pick_source_failed',
      drop_date: dropDate,
      pick_source: source,
      message: scrubMessage(error.message),
    });
  }
}

interface WalkResult {
  chosen: ActiveCandidate;
  runnerUp: ActiveCandidate | null;
  blockExhausted: boolean;
  source: PickedSource;
  rewrite: DropHeadlineRewriteOutput;
}

/** Why a candidate attempt did not produce a publishable Drop. Logged
 *  per-candidate as `drop_publish.candidate_skip` (with sub-event
 *  `drop_publish.question_skip` when the cause is an empty §12 question);
 *  the operator-pick path also surfaces it in its Telegram alert body. */
type CandidateSkipReason =
  | 'no_global_event_id'
  | 'text_fetch_failed'
  | 'rewrite_failed'
  | 'no_fair_question'
  | 'partial_debate_payload'
  | 'fabricated_quotes'
  | 'imbalanced_sides'
  | 'stale_question'
  | 's3_invariant_fail';

interface CandidateAttempt {
  readonly kind: 'ok' | 'skip';
  readonly reason?: CandidateSkipReason;
  readonly source?: PickedSource;
  readonly rewrite?: DropHeadlineRewriteOutput;
}

/** Walk ranked candidates and return the first publishable one. A
 *  candidate is "publishable" iff `tryPublishCandidate` returns `ok` —
 *  which bundles the §12-§14 debate gate (empty question / fabricated
 *  quotes / word-cap retry) with the existing source-text fetch gate.
 *  Honors blockedClusters in walk-mode (per-candidate skip of blocked
 *  clusters) unless blockExhaustedMode is true (§5 "never skip a day"
 *  pass B). Returns null if no candidate yielded a publishable Drop. */
async function walkCandidates(
  deps: Parameters<JobHandler>[1],
  candidates: ReadonlyArray<ActiveCandidate>,
  blockedClusters: ReadonlySet<string>,
  blockExhaustedMode: boolean,
): Promise<WalkResult | null> {
  const ranked = [...candidates].sort((a, b) => b.rank_score - a.rank_score);
  for (const chosen of ranked) {
    if (!blockExhaustedMode && blockedClusters.has(chosen.dedup_cluster_id)) continue;
    const attempt = await tryPublishCandidate(deps, chosen);
    if (attempt.kind === 'ok') {
      const runnerUp = ranked.find((c) => c.dedup_cluster_id !== chosen.dedup_cluster_id) ?? null;
      return {
        chosen,
        runnerUp,
        blockExhausted: blockExhaustedMode,
        source: attempt.source!,
        rewrite: attempt.rewrite!,
      };
    }
    logCandidateSkip(deps, chosen, attempt.reason!);
  }
  return null;
}

/** The fail-open rewrite — every field empty. Returned when the LLM
 *  provider is throwing (fail-open posture, §header); the handler then
 *  falls back to source.title verbatim for the headline and inserts
 *  NULL on all four debate columns, matching a legacy Drop. */
const EMPTY_REWRITE: DropHeadlineRewriteOutput = {
  headline: '',
  summary: '',
  claim: '',
  debate_question: '',
  debate_context: '',
  debate_for_short: '',
  debate_against_short: '',
};

/** Try to make one candidate publishable: fetch its source text (for
 *  reputable) and run the headline rewrite under the §12-§14 debate
 *  gate. Returns `ok` + the picked source + the debate-complete rewrite
 *  on success, or `skip` + a reason on a content gate failure
 *  (empty question, partial payload, fabricated quotes). A rewrite THROW
 *  (provider outage, Zod parse, etc.) does NOT skip the candidate — it
 *  returns `ok` with EMPTY_REWRITE, preserving the fail-open contract
 *  from the file header (Drop ships with raw source_title + NULL debate
 *  columns on provider outage). Exposed for the operator-pick branch,
 *  which calls this directly on the single operator-picked candidate so
 *  it can surface the specific content-gate failure in its Telegram
 *  alert. */
async function tryPublishCandidate(
  deps: Parameters<JobHandler>[1],
  candidate: ActiveCandidate,
): Promise<CandidateAttempt> {
  let source: PickedSource;
  if (candidate.evidence_tier === 'primary' || candidate.evidence_tier === 'direct') {
    source = pickedFromCandidate(candidate);
  } else {
    if (!candidate.global_event_id) {
      return { kind: 'skip', reason: 'no_global_event_id' };
    }
    const fetched = await tryFetchReputableText(deps, candidate);
    if (fetched.kind === 's3_invariant_fail') {
      return { kind: 'skip', reason: 's3_invariant_fail' };
    }
    if (fetched.kind === 'fetch_failed') {
      return { kind: 'skip', reason: 'text_fetch_failed' };
    }
    source = pickedFromText(fetched.text, fetched.additionalSources);
  }
  const rewriteOutcome = await runRewriteWithRetries(deps, candidate, source);
  if (rewriteOutcome.kind === 'ok') {
    return { kind: 'ok', source, rewrite: rewriteOutcome.rewrite };
  }
  // Provider-level failure → fail-open (same contract as before the
  // debate gate landed). Content-level failures skip the candidate so
  // the walker can try the next one.
  if (rewriteOutcome.reason === 'rewrite_failed') {
    return { kind: 'ok', source, rewrite: EMPTY_REWRITE };
  }
  return rewriteOutcome;
}

/** Run drop_headline_rewrite under the §12-§14 debate gate, with at
 *  most one regenerate-retry. Resolution rules:
 *    - first throws         → skip rewrite_failed (no retry — the dedup
 *                             alerter already fired; retry would just
 *                             re-fire against the same provider outage).
 *    - debate_question=''   → skip no_fair_question.
 *    - partial payload      → skip partial_debate_payload.
 *    - fabricated quotes    → retry once; if retry still has fabricated
 *                             quotes, skip fabricated_quotes.
 *    - word-cap overrun     → retry once; if retry still over, truncate
 *                             the offending short(s) at a word boundary
 *                             and return ok.
 *    - retry empty/partial  → the retry's judgment wins: skip accordingly.
 */
async function runRewriteWithRetries(
  deps: Parameters<JobHandler>[1],
  candidate: ActiveCandidate,
  source: PickedSource,
): Promise<
  { kind: 'ok'; rewrite: DropHeadlineRewriteOutput } | { kind: 'skip'; reason: CandidateSkipReason }
> {
  const sourceText = normalizeQuoteChars(`${source.title}\n${source.summary ?? ''}`);
  const first = await rewriteOnce(deps, candidate, source);
  if (first === 'failed') return { kind: 'skip', reason: 'rewrite_failed' };
  if (first.debate_question === '') return { kind: 'skip', reason: 'no_fair_question' };
  if (isDebatePayloadPartial(first)) return { kind: 'skip', reason: 'partial_debate_payload' };
  if (isStaleQuestion(first)) return { kind: 'skip', reason: 'stale_question' };

  const firstQuotesOk =
    allQuotesVerbatim(first.debate_for_short, sourceText) &&
    allQuotesVerbatim(first.debate_against_short, sourceText);
  const firstWordsOk =
    countWords(first.debate_for_short) <= MAX_SHORT_WORDS &&
    countWords(first.debate_against_short) <= MAX_SHORT_WORDS;
  const firstSidesOk = sidesBalanced(first);
  if (firstQuotesOk && firstWordsOk && firstSidesOk) return { kind: 'ok', rewrite: first };

  const retry = await rewriteOnce(deps, candidate, source);
  if (retry === 'failed') return { kind: 'skip', reason: 'rewrite_failed' };
  if (retry.debate_question === '') return { kind: 'skip', reason: 'no_fair_question' };
  if (isDebatePayloadPartial(retry)) return { kind: 'skip', reason: 'partial_debate_payload' };
  if (isStaleQuestion(retry)) return { kind: 'skip', reason: 'stale_question' };

  const retryQuotesOk =
    allQuotesVerbatim(retry.debate_for_short, sourceText) &&
    allQuotesVerbatim(retry.debate_against_short, sourceText);
  if (!retryQuotesOk) return { kind: 'skip', reason: 'fabricated_quotes' };
  if (!sidesBalanced(retry)) return { kind: 'skip', reason: 'imbalanced_sides' };

  const needsTruncate =
    countWords(retry.debate_for_short) > MAX_SHORT_WORDS ||
    countWords(retry.debate_against_short) > MAX_SHORT_WORDS;
  if (!needsTruncate) return { kind: 'ok', rewrite: retry };
  return {
    kind: 'ok',
    rewrite: {
      ...retry,
      debate_for_short:
        countWords(retry.debate_for_short) > MAX_SHORT_WORDS
          ? truncateToWords(retry.debate_for_short, MAX_SHORT_WORDS)
          : retry.debate_for_short,
      debate_against_short:
        countWords(retry.debate_against_short) > MAX_SHORT_WORDS
          ? truncateToWords(retry.debate_against_short, MAX_SHORT_WORDS)
          : retry.debate_against_short,
    },
  };
}

function logCandidateSkip(
  deps: Parameters<JobHandler>[1],
  candidate: ActiveCandidate,
  reason: CandidateSkipReason,
): void {
  const event =
    reason === 'no_fair_question' ? 'drop_publish.question_skip' : 'drop_publish.candidate_skip';
  deps.logger.info({
    event,
    candidateId: candidate.id,
    globalEventId: candidate.global_event_id,
    evidenceTier: candidate.evidence_tier,
    reason,
  });
}

function humanCandidateSkipReason(reason: CandidateSkipReason): string {
  switch (reason) {
    case 'no_global_event_id':
      return "the pick has no cluster ID (can't source the article text)";
    case 'text_fetch_failed':
      return "couldn't fetch the article text from any cluster outlet";
    case 'rewrite_failed':
      return 'the headline rewrite AI call failed';
    case 'no_fair_question':
      return 'no fair yes/no question emerged from the source';
    case 'partial_debate_payload':
      return 'the rewrite returned a half-filled debate payload';
    case 'fabricated_quotes':
      return 'the rewrite produced quotation marks not found verbatim in the source';
    case 'imbalanced_sides':
      return 'the two debate sides are not comparable in substance (parity check failed)';
    case 'stale_question':
      return 'the question re-litigates an event whose outcome is already decided';
    case 's3_invariant_fail':
      return 'the cluster lacks ≥2 allowlisted outlets from ≥2 lean-groups';
  }
}

/** Result of a reputable text-fetch attempt.
 *    - 'ok'                 → text fetched AND S3 outlet-balance invariant
 *                             holds; additionalSources carries the other
 *                             allowlisted news-type URLs for the row.
 *    - 's3_invariant_fail'  → cluster lacks ≥2 allowlisted outlets from
 *                             ≥2 lean-groups at publish time (defense in
 *                             depth against the SQL RPC — the cluster can
 *                             drift between candidate pick and publish).
 *    - 'fetch_failed'       → no outlet yielded readable text / the DB
 *                             reads failed / there was no fetch impl. */
type ReputableFetchResult =
  | { kind: 'ok'; text: DropTextSource; additionalSources: readonly string[] }
  | { kind: 's3_invariant_fail' }
  | { kind: 'fetch_failed' };

/** Load a reputable candidate's GDELT cluster outlets + best_news_url,
 *  enforce the S3 outlet-balance invariant at publish time (≥2 allowlisted
 *  news-type outlets from ≥2 distinct lean-groups), and fetch the first
 *  readable one. On invariant pass, collects the other allowlisted news-
 *  type URLs for `news_topics.additional_sources`. */
async function tryFetchReputableText(
  deps: Parameters<JobHandler>[1],
  candidate: ActiveCandidate,
): Promise<ReputableFetchResult> {
  if (!candidate.global_event_id) return { kind: 'fetch_failed' };
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  if (!fetchImpl) {
    deps.logger.warn({
      event: 'drop_publish.no_fetch_impl',
      candidateId: candidate.id,
    });
    return { kind: 'fetch_failed' };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: clusterData, error: clusterErr } = (await (deps.supabase as any)
    .from('gdelt_event_cluster')
    .select('best_news_url, best_news_host')
    .eq('global_event_id', candidate.global_event_id)
    .maybeSingle()) as {
    data: { best_news_url: string | null; best_news_host: string | null } | null;
    error: { message: string } | null;
  };
  if (clusterErr) {
    deps.logger.warn({
      event: 'drop_publish.cluster_fetch_failed',
      candidateId: candidate.id,
      message: scrubMessage(clusterErr.message),
    });
    return { kind: 'fetch_failed' };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: outletData, error: outletErr } = (await (deps.supabase as any)
    .from('gdelt_event_cluster_outlet')
    .select('url, host, outlet_type')
    .eq('global_event_id', candidate.global_event_id)) as {
    data: GdeltClusterOutletRow[] | null;
    error: { message: string } | null;
  };
  if (outletErr) {
    deps.logger.warn({
      event: 'drop_publish.outlet_fetch_failed',
      candidateId: candidate.id,
      message: scrubMessage(outletErr.message),
    });
    return { kind: 'fetch_failed' };
  }
  const outlets = outletData ?? [];
  if (!clusterOutletsSatisfyS3(outlets)) {
    deps.logger.info({
      event: 'drop_publish.s3_invariant_fail',
      candidateId: candidate.id,
      globalEventId: candidate.global_event_id,
    });
    return { kind: 's3_invariant_fail' };
  }
  const sources = pickTextSources(
    outlets,
    clusterData?.best_news_url ?? null,
    clusterData?.best_news_host ?? null,
  );
  if (sources.length === 0) return { kind: 'fetch_failed' };
  const text = await fetchFirstReadable(fetchImpl, sources, PER_CANDIDATE_TEXT_FETCH_ATTEMPTS);
  if (text === null) return { kind: 'fetch_failed' };
  const additionalSources = collectAllowlistedOutletUrls(outlets, text.url);
  return { kind: 'ok', text, additionalSources };
}

/** S3 outlet-balance invariant: the cluster must carry ≥2 distinct
 *  allowlisted news-type outlets from ≥2 distinct lean-groups. The SQL
 *  RPC `pick_drop_eligible_candidates` enforces this at candidate-pool
 *  time, but a stale outlet row or a race between pool-pick and publish
 *  could leave a cluster that no longer qualifies. Enforce here too so
 *  the news_topics row can never be written with a single-outlet, single-
 *  group cluster behind it — which is exactly the "only NPR" Netanyahu
 *  Drop we saw. */
function clusterOutletsSatisfyS3(outlets: ReadonlyArray<GdeltClusterOutletRow>): boolean {
  const hosts = new Set<string>();
  const groups = new Set<OutletGroup>();
  for (const o of outlets) {
    if (o.outlet_type !== 'news') continue;
    const outlet = lookupOutlet(o.host);
    if (outlet === null) continue;
    if (outlet.type !== 'news') continue;
    hosts.add(outlet.domain);
    groups.add(leanToGroup(outlet.lean));
    if (hosts.size >= 2 && groups.size >= 2) return true;
  }
  return false;
}

/** Collect the other allowlisted news-type outlet URLs from the cluster,
 *  excluding the primary (already stamped as primary_source_url). HTTPS-
 *  only and deduped by apex domain so a cluster with two CNN mentions
 *  does not render two CNN pills. Order is the DB's row order (trending-
 *  signal insert order from news-ingest), which is already roughly
 *  outlet-recency. */
function collectAllowlistedOutletUrls(
  outlets: ReadonlyArray<GdeltClusterOutletRow>,
  primaryUrl: string,
): readonly string[] {
  const seenDomains = new Set<string>();
  const out: string[] = [];
  for (const o of outlets) {
    if (o.outlet_type !== 'news') continue;
    if (o.url === primaryUrl) continue;
    if (!o.url.startsWith('https://')) continue;
    const outlet = lookupOutlet(o.host);
    if (outlet === null) continue;
    if (outlet.type !== 'news') continue;
    if (seenDomains.has(outlet.domain)) continue;
    seenDomains.add(outlet.domain);
    out.push(o.url);
  }
  return out;
}

/** Generate a slug from the source title + ET date. Citext-unique on
 *  news_topics.slug; collisions retry once with a -2, -3 suffix
 *  before giving up. */
async function generateSlug(
  deps: Parameters<JobHandler>[1],
  candidate: ActiveCandidate,
  now: Date,
): Promise<string> {
  const datePart = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const base = candidate.source_title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  const fallback = `drop-${datePart}-${candidate.id.slice(0, 8)}`;
  const slug = base.length > 0 ? `${datePart}-${base}` : fallback;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = (await (deps.supabase as any)
    .from('news_topics')
    .select('slug')
    .eq('slug', slug)
    .maybeSingle()) as { data: { slug: string } | null; error: unknown };
  if (!data) return slug;
  for (let i = 2; i < 10; i += 1) {
    const trySlug = `${slug}-${i}`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: existing } = (await (deps.supabase as any)
      .from('news_topics')
      .select('slug')
      .eq('slug', trySlug)
      .maybeSingle()) as { data: { slug: string } | null };
    if (!existing) return trySlug;
  }
  return `${slug}-${candidate.id.slice(0, 8)}`;
}

async function stampPayload(
  deps: Parameters<JobHandler>[1],
  rowId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = (await (deps.supabase as any)
    .from('scheduled_jobs')
    .update({ payload })
    .eq('id', rowId)) as { error: { message: string } | null };
  if (error) {
    throw new Error(`drop_publish: stamp payload: ${error.message}`);
  }
}

/** Call the ai-fabric drop_headline_rewrite task once. Returns the
 *  parsed output on success, or the `'failed'` sentinel on throw or
 *  when deps.invoke is absent (for which the caller treats it the
 *  same as a thrown provider error — "skip this candidate"). All
 *  logging + Telegram alerter wiring lives here so the per-candidate
 *  attempt loop in `runRewriteWithRetries` stays declarative. */
async function rewriteOnce(
  deps: Parameters<JobHandler>[1],
  candidate: ActiveCandidate,
  source: PickedSource,
): Promise<DropHeadlineRewriteOutput | 'failed'> {
  if (!deps.invoke) {
    deps.logger.warn({
      event: 'drop_publish.rewrite_skipped',
      reason: 'no_invoke',
      candidateId: candidate.id,
    });
    return 'failed';
  }
  try {
    const result = await deps.invoke({
      task: 'drop_headline_rewrite',
      system: DROP_HEADLINE_REWRITE_SYSTEM_PROMPT,
      user: buildDropHeadlineUserPrompt({
        sourceTitle: source.title,
        sourceUrl: source.url,
        sourceHost: source.host,
        sourceCategory: candidate.source_category,
        sourceSummary: source.summary,
      }),
      schema: DropHeadlineRewriteSchema,
      env: deps.providerEnv ?? { xaiAvailable: false, perplexityAvailable: false },
      projectedUsd: REWRITE_PROJECTED_USD,
      maxTokens: 1024,
    });
    return result.output as DropHeadlineRewriteOutput;
  } catch (err) {
    const issueDigest = aiErrorDigest(err);
    deps.logger.warn({
      event: 'drop_publish.rewrite_failed',
      candidateId: candidate.id,
      issueDigest,
    });
    void deps.alerter?.alert(
      'error',
      'drop_publish rewrite_failed',
      `candidate=${escapeHtml(candidate.id)} · see workers log for message`,
      {
        dedupKey: 'ai:rewrite_failed:drop_headline_rewrite',
        dedupTtlMs: 60 * 60_000,
      },
    );
    return 'failed';
  }
}

/** Call the ai-fabric topic_fact_explainer task (A4).
 *  PR C: now takes a PickedSource. */
async function generateFactExplainerSafely(
  deps: Parameters<JobHandler>[1],
  candidate: ActiveCandidate,
  source: PickedSource,
): Promise<FactExplainerOutput | null> {
  if (!deps.invoke) {
    deps.logger.warn({
      event: 'drop_publish.fact_explainer_skipped',
      reason: 'no_invoke',
      candidateId: candidate.id,
    });
    return null;
  }
  try {
    const result = await deps.invoke({
      task: 'topic_fact_explainer',
      system: TOPIC_FACT_EXPLAINER_SYSTEM_PROMPT,
      user: buildTopicFactExplainerUserPrompt({
        sourceTitle: source.title,
        sourceUrl: source.url,
        sourceHost: source.host,
        sourceCategory: candidate.source_category,
        sourceSummary: source.summary,
      }),
      schema: FactExplainerSchema,
      env: deps.providerEnv ?? { xaiAvailable: false, perplexityAvailable: false },
      projectedUsd: EXPLAINER_PROJECTED_USD,
      maxTokens: 1024,
    });
    const output = result.output as FactExplainerOutput;
    if (output.for_summary.trim().length === 0) {
      deps.logger.info({
        event: 'drop_publish.fact_explainer_empty',
        candidateId: candidate.id,
        posture: output.posture,
      });
      return null;
    }
    return output;
  } catch (err) {
    const issueDigest = aiErrorDigest(err);
    deps.logger.warn({
      event: 'drop_publish.fact_explainer_failed',
      candidateId: candidate.id,
      issueDigest,
    });
    void deps.alerter?.alert(
      'error',
      'drop_publish fact_explainer_failed',
      `candidate=${escapeHtml(candidate.id)} · see workers log for message`,
      {
        dedupKey: 'ai:failed:topic_fact_explainer',
        dedupTtlMs: 60 * 60_000,
      },
    );
    return null;
  }
}

async function enqueueDropFactCheck(
  deps: Parameters<JobHandler>[1],
  opts: { claimText: string; claimContext: string; refId: string; now: Date },
): Promise<boolean> {
  const dedupHash = createHash('sha256')
    .update(`${opts.claimText}\n---\n${opts.claimContext}`)
    .digest('hex');

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: upsertErr } = (await (deps.supabase as any).from('fact_check_claims').upsert(
    {
      claim_text: opts.claimText,
      claim_context: opts.claimContext,
      dedup_hash: dedupHash,
      ref_type: 'news_topic',
      ref_id: opts.refId,
    },
    { onConflict: 'dedup_hash', ignoreDuplicates: true },
  )) as { error: { message: string } | null };
  if (upsertErr) {
    deps.logger.warn({
      event: 'drop_publish.fact_check_upsert_failed',
      message: scrubMessage(upsertErr.message),
    });
    return false;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: claimRow, error: selectErr } = (await (deps.supabase as any)
    .from('fact_check_claims')
    .select('id')
    .eq('dedup_hash', dedupHash)
    .maybeSingle()) as { data: { id: string } | null; error: { message: string } | null };
  if (selectErr || !claimRow) {
    deps.logger.warn({
      event: 'drop_publish.fact_check_select_failed',
      message: scrubMessage(selectErr?.message ?? 'no row'),
    });
    return false;
  }

  const utcDay = opts.now.toISOString().slice(0, 10);
  const idempotencyKey = `${claimRow.id}:${utcDay}`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: jobErr } = (await (deps.supabase as any).from('scheduled_jobs').insert({
    job_type: 'fact_check',
    idempotency_key: idempotencyKey,
    payload: {
      claim_id: claimRow.id,
      enqueued_at: opts.now.toISOString(),
      enqueued_by: 'drop_publish',
    },
  })) as { error: { code?: string; message: string } | null };
  if (jobErr) {
    if (jobErr.code === '23505') return false;
    deps.logger.warn({
      event: 'drop_publish.fact_check_enqueue_failed',
      message: scrubMessage(jobErr.message),
    });
    return false;
  }
  return true;
}

export const __testing = {
  selectDropFromPool,
  decideCurationMode,
  todayDropAtEt,
  CLUSTER_BLOCK_DAYS,
  DOMINANCE_RATIO,
  PER_CANDIDATE_TEXT_FETCH_ATTEMPTS,
  MAX_SHORT_WORDS,
  sanitizeClaimContextField,
  factExplainerSafeParse: (value: unknown) => FactExplainerSchema.safeParse(value),
  dropHeadlineRewriteSafeParse: (value: unknown) => DropHeadlineRewriteSchema.safeParse(value),
  countWords,
  truncateToWords,
  allQuotesVerbatim,
  isDebatePayloadPartial,
  normalizeQuoteChars,
  humanCandidateSkipReason,
  sidesBalanced,
  isStaleQuestion,
  clusterOutletsSatisfyS3,
  collectAllowlistedOutletUrls,
  SIDE_PARITY_MIN_RATIO,
};
