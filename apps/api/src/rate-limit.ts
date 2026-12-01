// M5 — tRPC rate-limit middleware factories + the shared Lua scripts.
//
// Three factories share two Lua scripts. Each factory returns a
// `t.middleware(...)` that chains off `protectedProcedure` /
// `publicProcedure`; per-procedure budgets live at the call site
// alongside the procedure definition so the budget table is
// auditable in one spot.
//
//   aiSpendLimit({ daily, burst })  — TWO counters per request,
//                                      check-then-INCR (deny does
//                                      NOT increment). FAIL-CLOSED:
//                                      a Redis outage 429s the call
//                                      rather than leak $1+ of AI
//                                      spend. Used by factCheck.enqueue.
//
//   mutationLimit({ perMin, sharedKey? })
//                                    — SINGLE counter, INCR-then-check
//                                      (deny DOES increment). FAIL-OPEN:
//                                      a Redis outage logs and lets the
//                                      mutation through. Used by every
//                                      authed mutation. `sharedKey` lets
//                                      `matchmaking.enqueue`+`cancel`
//                                      and `pushSubscriptions.register`+
//                                      `unregister` share one counter.
//
//   publicLimit({ perMin })          — Same shape as mutationLimit, but
//                                      keyed by `ctx.clientIpCidr`
//                                      (the /24 IPv4 or /64 IPv6
//                                      group) instead of `ctx.userId`.
//                                      Used by auth.session +
//                                      tribes.list.
//
// Key shape: rl:{tier}:{procedure}:{subject}:{windowStart}
//   - tier      = ai | mut | pub
//   - procedure = the tRPC path slug, or a `sharedKey` for combined budgets
//   - subject   = u:{userId} for authed tiers; ip:{CIDR} for public tier
//   - windowStart = floor(epochMs / windowMs) — embedded so processes
//                   share the same window without coordination
//
// Deny semantics:
//   - The SINGLE-gate factories (mutationLimit, queryLimit, publicLimit)
//     use INCR-then-check. The atomic INCR fires BEFORE the limit
//     check, so a denied call INCREMENTS the counter (cur lands at
//     limit+1). Practical impact: a user who hits 31/min on
//     battles.submitAnswer sees the next call 429. The 32nd attempt
//     would also see 429 and push the counter to 33. Counter resets
//     when the window expires. This is by-design — the alternative
//     (atomic check-then-INCR via Lua) costs one extra Lua round-trip
//     for the simple case and buys nothing operationally for general
//     mutations OR for polling reads. PR #62 round-1 security-reviewer
//     MEDIUM-1 confirmed: no practical bypass, only cosmetic
//     over-counting on a blocked client for the window duration.
//   - The COMBINED-atomic factory (aiSpendLimit) uses check-then-INCR
//     across BOTH counters atomically inside Lua. A denied call does
//     NOT increment EITHER counter — necessary because the daily
//     window is 86400s; allowing the 21st call (deny) to push the
//     daily counter to 21 would mean the user is now over-counted for
//     the rest of the day even if their next attempt is days later
//     after the counter was supposed to roll over.

import { TRPCError } from '@trpc/server';

import type { RedisClient } from './context.js';
// Implementation details (Lua scripts, key builders, window sizes) live
// in `rate-limit.internal.ts`. Production code MUST NOT import from
// `.internal.ts` — only the middleware factories defined below should.
// PR #56 r2 security-reviewer L-internals.
import {
  authedKey,
  BURST_WINDOW_SEC,
  COMBINED_ATOMIC_LUA,
  DAILY_WINDOW_SEC,
  GLOBAL_PROCEDURE_NAME,
  GLOBAL_WINDOW_SEC,
  hybridPublicKey,
  MUTATION_WINDOW_SEC,
  publicKey,
  PUBLIC_WINDOW_SEC,
  QUERY_WINDOW_SEC,
  SINGLE_GATE_LUA,
} from './rate-limit.internal.js';
import { middleware } from './trpc.js';

// Lua scripts, key builders, window sizes are imported above from
// `rate-limit.internal.ts` (see header). Everything below operates on
// those imports.

// (Lua scripts, window sizes, and key builders all live in
// `rate-limit.internal.ts` — see the import block at the top of this
// file. This module composes them into the public middleware factories.)

// ---------------------------------------------------------------------------
// Shared checkAndIncrement helpers — exported for the Fastify outer hook
// in server.ts to reuse without going through tRPC.
// ---------------------------------------------------------------------------

export interface SingleGateResult {
  readonly allowed: boolean;
  readonly current: number;
  /** Seconds until the window key expires. Used for Retry-After. */
  readonly retryAfterSec: number;
  /** True if the helper short-circuited due to a thrown Redis error. */
  readonly redisDown: boolean;
}

export async function checkAndIncrementSingle(
  redis: RedisClient,
  key: string,
  limit: number,
  windowSec: number,
  failOpen: boolean,
  /**
   * Step size for the atomic INCRBY. Defaults to 1. Callers that want
   * a single request to register as N (e.g. a tRPC POST batch of N
   * procedures counted at the Fastify-layer IP floor) pass the batch
   * size here. Values below 1 are clamped by the Lua script.
   */
  incrBy = 1,
): Promise<SingleGateResult> {
  try {
    const raw = await redis.eval(SINGLE_GATE_LUA, [key], [windowSec, incrBy]);
    // SINGLE_GATE_LUA returns [cur, ttl]. Accept legacy single-number
    // returns as well (cur only, ttl = window) so a half-deployed
    // helper doesn't crash — bounded by Number.isFinite below.
    let current: number;
    let ttlSec: number;
    if (Array.isArray(raw) && raw.length >= 2) {
      current = Number(raw[0]);
      ttlSec = Number(raw[1]);
    } else {
      current = typeof raw === 'number' ? raw : Number(raw);
      ttlSec = windowSec;
    }
    if (!Number.isFinite(current)) {
      // Bad return — treat as Redis-down and use failOpen policy.
      return { allowed: failOpen, current: -1, retryAfterSec: windowSec, redisDown: true };
    }
    // TTL <= 0 fall-back: -1 means no TTL set, -2 means key missing.
    // Either should not happen post-INCR+EXPIRE, but if it does,
    // advise clients to wait one window length.
    const retryAfterSec = ttlSec > 0 ? Math.ceil(ttlSec) : windowSec;
    return { allowed: current <= limit, current, retryAfterSec, redisDown: false };
  } catch {
    // Upstash REST timeout / network / parse error.
    return { allowed: failOpen, current: -1, retryAfterSec: windowSec, redisDown: true };
  }
}

export interface CombinedGateResult {
  readonly allowed: boolean;
  readonly deniedBy: 'daily' | 'burst' | '';
  readonly dailyCount: number;
  readonly burstCount: number;
  /**
   * Seconds until the denying key expires. -1 on allowed path. Used
   * for an accurate Retry-After header — a daily deny carries up to
   * 86400s; a burst deny carries up to 60s.
   */
  readonly retryAfterSec: number;
  readonly redisDown: boolean;
}

export async function checkAndIncrementCombined(
  redis: RedisClient,
  dailyKey: string,
  burstKey: string,
  dailyLimit: number,
  burstLimit: number,
  failOpen: boolean,
): Promise<CombinedGateResult> {
  try {
    const raw = (await redis.eval(
      COMBINED_ATOMIC_LUA,
      [dailyKey, burstKey],
      [dailyLimit, DAILY_WINDOW_SEC, burstLimit, BURST_WINDOW_SEC],
    )) as [number | string, string, number | string, number | string, number | string];
    // COMBINED_ATOMIC_LUA returns 5-tuple [allowed, deniedBy, d, b, ttl].
    if (!Array.isArray(raw) || raw.length < 4) {
      return {
        allowed: failOpen,
        deniedBy: '',
        dailyCount: -1,
        burstCount: -1,
        retryAfterSec: BURST_WINDOW_SEC,
        redisDown: true,
      };
    }
    const allowedRaw = Number(raw[0]);
    const allowed = allowedRaw === 1;
    const deniedBy =
      (raw[1] as string) === 'daily' || (raw[1] as string) === 'burst'
        ? (raw[1] as 'daily' | 'burst')
        : '';
    const ttlRaw = raw.length >= 5 ? Number(raw[4]) : -1;
    // Allowed path: TTL is meaningless; ignore. Deny path: TTL <= 0
    // shouldn't happen (key just GET'd successfully), but fall back to
    // the window length of the denying gate.
    let retryAfterSec: number;
    if (allowed) {
      retryAfterSec = -1;
    } else if (ttlRaw > 0) {
      retryAfterSec = Math.ceil(ttlRaw);
    } else {
      retryAfterSec = deniedBy === 'daily' ? DAILY_WINDOW_SEC : BURST_WINDOW_SEC;
    }
    return {
      allowed,
      deniedBy,
      dailyCount: Number(raw[2]),
      burstCount: Number(raw[3]),
      retryAfterSec,
      redisDown: false,
    };
  } catch {
    return {
      allowed: failOpen,
      deniedBy: '',
      dailyCount: -1,
      burstCount: -1,
      retryAfterSec: BURST_WINDOW_SEC,
      redisDown: true,
    };
  }
}

// ---------------------------------------------------------------------------
// Typed cause for TRPCError — eliminates the `as unknown as Error` casts.
//
// Before: throw sites wrote `cause: { retryAfterSec } as unknown as Error`
// and the `responseMeta` consumer in server.ts read it back via
// `cause as { retryAfterSec?: number } | undefined`. Two unsafe casts
// at opposite ends of a string-typed contract — a rename or shape drift
// on either side silently fell through to a hardcoded 60s Retry-After
// fallback with no compile-time signal.
//
// After: `RateLimitCause` is a real Error subclass (satisfies tRPC's
// `TRPCError.cause: Error | undefined` requirement legitimately) and
// `extractRetryAfterSec` does an `instanceof RateLimitCause` check at
// the consumer site — typed both ways, zero casts. PR #62 round-3
// leftover #8.
// ---------------------------------------------------------------------------

export class RateLimitCause extends Error {
  readonly retryAfterSec: number;
  constructor(retryAfterSec: number) {
    super(`rate-limit retry-after ${retryAfterSec}s`);
    this.name = 'RateLimitCause';
    this.retryAfterSec = retryAfterSec;
  }
}

/**
 * Read the rate-limit `Retry-After` value from a TRPCError's `cause`.
 * Falls back to `fallbackSec` when the cause is absent, of the wrong
 * type, or carries a non-positive `retryAfterSec`. The fallback is
 * EXPLICIT — if a future refactor swaps the cause shape without
 * updating both ends, `instanceof RateLimitCause` returns false and
 * the fallback fires loudly (logged via the consumer's own
 * observability), not silently.
 */
export function extractRetryAfterSec(cause: unknown, fallbackSec: number): number {
  if (cause instanceof RateLimitCause && cause.retryAfterSec > 0) {
    return cause.retryAfterSec;
  }
  return fallbackSec;
}

// ---------------------------------------------------------------------------
// Middleware factories
// ---------------------------------------------------------------------------

// Allowlist regex for the `procedure` argument embedded into Redis keys
// at `rl:${tier}:${procedure}:u:${userId}:${windowStart}`. All current
// call sites pass hard-coded string literals — not exploitable today —
// but a future caller passing a dynamic or slash-containing string
// could corrupt the Redis key namespace (e.g. inject a `:` and silently
// redirect counter increments to another tier or user). The factory
// throws at MODULE-LOAD time when the router files import this file
// and wire their procedures, so a malformed slug is a fail-fast boot
// error rather than a runtime data-shape bug — symmetric guard to the
// UUID validation `subjectSchema.parse()` applies on `userId`. PR #65
// round-3 reviewer MEDIUM-2.
const PROCEDURE_RE = /^[a-zA-Z][a-zA-Z0-9._-]*$/;

function assertProcedureSlug(factory: string, slug: string): void {
  if (!PROCEDURE_RE.test(slug)) {
    throw new Error(
      `${factory}: invalid procedure slug ${JSON.stringify(slug)} — ` +
        `must match ${PROCEDURE_RE.source}`,
    );
  }
}

interface AiSpendOpts {
  /** Daily call budget. Rolls over on UTC day boundary. */
  readonly daily: number;
  /** Burst budget per 60s window inside the daily. Both must pass. */
  readonly burst: number;
}

export function aiSpendLimit(procedure: string, opts: AiSpendOpts) {
  // PR #67 round-2 reviewer LOW-3 (INFO-1 in round-1). Symmetric guard
  // to queryLimit/mutationLimit. aiSpendLimit's slug embeds into BOTH
  // the daily and burst counters; a malformed slug here would corrupt
  // the AI spend ledger keys, not just a rate-limit counter — higher
  // ledger-integrity impact than the other tiers.
  assertProcedureSlug('aiSpendLimit', procedure);
  return middleware(async ({ ctx, next }) => {
    if (!ctx.userId) {
      // Should be unreachable — aiSpendLimit only chains after
      // protectedProcedure — but explicit guard keeps a bad refactor
      // honest.
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Sign in required.' });
    }
    const now = Date.now();
    const dailyKey = authedKey('ai', procedure, ctx.userId, DAILY_WINDOW_SEC, now);
    const burstKey = authedKey('ai', procedure, ctx.userId, BURST_WINDOW_SEC, now);
    const result = await checkAndIncrementCombined(
      ctx.redis,
      dailyKey,
      burstKey,
      opts.daily,
      opts.burst,
      /* failOpen */ false,
    );
    if (result.redisDown) {
      // AI-spend fails-CLOSED. A Redis outage 429s the call rather than
      // leak $1+ of AI spend during the window. Structured log so an
      // operator notices the outage.

      console.warn(
        JSON.stringify({
          event: 'rate_limit.redis_down',
          tier: 'ai',
          procedure,
          posture: 'fail-closed',
        }),
      );
      throw new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: 'Rate limit unavailable. Try again shortly.',
        cause: new RateLimitCause(BURST_WINDOW_SEC),
      });
    }
    if (!result.allowed) {
      // Wire message redacts the numeric cap — server-side log gets
      // the full classification. Disclosing "(burst (3/min))" lets an
      // adversary calibrate just under the cap. PR #56 r2 reviewer
      // MEDIUM-redaction.
      const which = result.deniedBy === 'burst' ? 'burst' : 'daily';

      console.warn(
        JSON.stringify({
          event: 'rate_limit.deny',
          tier: 'ai',
          procedure,
          deniedBy: result.deniedBy,
          dailyCount: result.dailyCount,
          burstCount: result.burstCount,
          retryAfterSec: result.retryAfterSec,
        }),
      );
      throw new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: `Rate limit exceeded (${which}).`,
        // Carries retryAfterSec through to responseMeta in server.ts
        // so the Retry-After header reflects the ACTUAL window of the
        // denying gate — 86400s for daily, 60s for burst.
        cause: new RateLimitCause(result.retryAfterSec),
      });
    }
    return next();
  });
}

interface MutationOpts {
  /** Per-minute call budget for the authed user. */
  readonly perMin: number;
  /**
   * Optional shared counter key — when two procedures share a budget
   * (matchmaking.enqueue + cancel; pushSubscriptions.register +
   * unregister), pass the same `sharedKey` to both middleware
   * invocations. The counter key uses `sharedKey` in place of the
   * tRPC procedure slug.
   */
  readonly sharedKey?: string;
}

export function mutationLimit(procedure: string, opts: MutationOpts) {
  const counterName = opts.sharedKey ?? procedure;
  // Validate the value that actually hits the Redis key — `counterName`
  // resolves to either `sharedKey` (when two procedures share a budget,
  // e.g. matchmaking.enqueue + cancel) or `procedure`. Whichever lands
  // in `rl:mut:<X>:u:...` must clear the allowlist.
  assertProcedureSlug('mutationLimit', counterName);
  return middleware(async ({ ctx, next }) => {
    if (!ctx.userId) {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Sign in required.' });
    }
    const now = Date.now();
    const key = authedKey('mut', counterName, ctx.userId, MUTATION_WINDOW_SEC, now);
    const result = await checkAndIncrementSingle(
      ctx.redis,
      key,
      opts.perMin,
      MUTATION_WINDOW_SEC,
      /* failOpen */ true,
    );
    if (result.redisDown) {
      console.warn(
        JSON.stringify({
          event: 'rate_limit.redis_down',
          tier: 'mut',
          procedure: counterName,
          posture: 'fail-open',
        }),
      );
      return next();
    }
    if (!result.allowed) {
      throw new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: 'Rate limit exceeded.',
        cause: new RateLimitCause(result.retryAfterSec),
      });
    }
    return next();
  });
}

// Static map of query procedure → server-side DB fan-out count.
// Used to enrich the redis_down warn log (M-2(a)) so an Upstash
// outage that re-opens the high-fan-out read path is queryable in
// logs. `poolRisk` is derived from fanOut: anything ≥ 4 queries is
// 'high' because it's the class of read that exhausts the Supabase
// pool first under uncapped load (debates.getBattle, the round-3
// reviewer's specific concern). Values pulled from the recon (PR #62
// summary table); update when a procedure's server implementation
// changes. PR #62 round-1 security-reviewer MEDIUM-2(a).
const QUERY_FAN_OUT: Record<string, number> = {
  'battles.getRound': 1,
  'battles.getBattle': 3,
  'debates.getBattle': 5,
  'matchmaking.getStatus': 0, // pure Redis — no DB queries
  'user.me': 3, // 1 RPC sequential + 2 parallel
  // 1 primary news_topics query + up to `limit` (max 50 per
  // listInputSchema) per-topic opinion_shifts stance lookups fanned
  // out via Promise.all. feed.list limit default is 1 (one query),
  // so the common case under-counts if we encoded 51; the max case
  // is 51. Encode the upper bound so pool-risk observability during
  // a Redis-down fail-open window reflects worst case. (security-
  // reviewer PR #196 v3 Medium.)
  'feed.list': 51,
  // Single RPC call to topic_stance_split, one row back. Explicit
  // entry per security-reviewer on the v1 branch of this feature
  // (feat/post-vote-split, PR #308) so Redis-down observability
  // reflects the real fan-out instead of the default `1`.
  'feed.getSplit': 1,
  // comments.list: 1 top-level page scan + 1 bulk-replies scan (bounded
  // to ≤20 parents) + 1 bulk comment_likes membership scan. Three reads
  // fan out per call.
  'comments.list': 3,
  'comments.listReplies': 2, // 1 page scan + 1 comment_likes membership
  'comments.count': 1, // single count aggregate
  'factCheck.getVerdict': 1, // defensive default; no client caller today
  'pushSubscriptions.listMine': 1, // defensive default; no client caller today
  'wallet.balance': 2, // wallets + users in parallel
  'wallet.transactions': 1, // single keyset seek (index-only)
  'wallet.ghostEarnings': 1, // single SECURITY INVOKER aggregate RPC
  // 2 sequential queries: news_topics archive scan (bounded to 25 rows)
  // + opinion_shifts stance join (bounded to the ≤25 topicIds). Encoded
  // as the real procedure count so a Redis-down fail-open window
  // surfaces honest pool pressure rather than the default `1`.
  // (security-reviewer PR #272 INFO.)
  'take5.getStack': 2,
};

function classifyPoolRisk(fanOut: number): 'low' | 'medium' | 'high' {
  if (fanOut >= 4) return 'high';
  if (fanOut >= 2) return 'medium';
  return 'low';
}

// ---------------------------------------------------------------------------
// queryLimit — read-tier middleware. Sibling to mutationLimit:
//   - keys on ctx.userId (authed reads only — anon queries gated upstream
//     by protectedProcedure where it applies)
//   - fail-OPEN on Redis outage (matches mutation tier — a brief Upstash
//     blip should not 429 polling reads and brick the live battle UI)
//   - reuses SINGLE_GATE_LUA via checkAndIncrementSingle, so TTL-based
//     Retry-After is threaded through `cause` for the responseMeta header
//   - SEPARATE NAMESPACE: tier label 'q' — counter shape is
//     `rl:q:{procedure}:u:{userId}:{windowStart}`. A user hammering
//     battles.getRound at 180/min does NOT eat into their mutation budget
//     for battles.submitAnswer or any other procedure.
// Closes the M5.1 polling-query gap: round-3 reviewer flagged
// debates.getBattle (5-query fan-out at 0.5Hz) and battles.getRound
// (1Hz) as exhausting the DB pool before the IP-keyed outer hook fires.
// ---------------------------------------------------------------------------
interface QueryOpts {
  /** Per-minute call budget for the authed user on this query procedure. */
  readonly perMin: number;
}

export function queryLimit(procedure: string, opts: QueryOpts) {
  assertProcedureSlug('queryLimit', procedure);
  return middleware(async ({ ctx, next }) => {
    if (!ctx.userId) {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Sign in required.' });
    }
    const now = Date.now();
    const key = authedKey('q', procedure, ctx.userId, QUERY_WINDOW_SEC, now);
    const result = await checkAndIncrementSingle(
      ctx.redis,
      key,
      opts.perMin,
      QUERY_WINDOW_SEC,
      /* failOpen */ true,
    );
    if (result.redisDown) {
      // M-2(a): structured Upstash-outage warn enriched with fanOut +
      // poolRisk so an outage that re-opens the high-fan-out read path
      // (debates.getBattle 5q, battles.getBattle / user.me 3q) is
      // queryable in logs. ADDITIVE — control flow is unchanged: we
      // still `return next()` and the request proceeds. The log is the
      // signal an operator queries during an outage to see exactly
      // which query procedures are running uncapped. Round-3 follow-up
      // (queued, not in scope here) is whether the high-risk
      // procedures should fail-CLOSED instead.
      const fanOut = QUERY_FAN_OUT[procedure] ?? 1;
      console.warn(
        JSON.stringify({
          event: 'rate_limit.redis_down',
          tier: 'q',
          procedure,
          posture: 'fail-open',
          fanOut,
          poolRisk: classifyPoolRisk(fanOut),
        }),
      );
      return next();
    }
    if (!result.allowed) {
      // Structured deny log so per-procedure deny frequency is observable
      // in production. The wire message stays the redacted "Rate limit
      // exceeded." (no budget value disclosed); only `retryAfterSec`
      // lands server-side. Round-2 reviewer LOW-1: previously also logged
      // `current: result.current` (copied from aiSpendLimit's pattern),
      // dropped to match `mutationLimit` — counter visibility is lower
      // value for a polling read tier and creates a calibrate-just-under-
      // cap signal if logs ever land in a less-privileged sink.
      console.warn(
        JSON.stringify({
          event: 'rate_limit.deny',
          tier: 'q',
          procedure,
          retryAfterSec: result.retryAfterSec,
        }),
      );
      throw new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: 'Rate limit exceeded.',
        cause: new RateLimitCause(result.retryAfterSec),
      });
    }
    return next();
  });
}

interface PublicOpts {
  readonly perMin: number;
}

export function publicLimit(procedure: string, opts: PublicOpts) {
  // PR #67 round-2 reviewer LOW-2 (round-1 too). Closes the asymmetry
  // PR #67 commit ef0186f created when adding the guard to queryLimit
  // and mutationLimit only. publicLimit's slug embeds into the
  // IP-keyed Redis key the same way — a malformed slug would corrupt
  // its key namespace identically.
  assertProcedureSlug('publicLimit', procedure);
  return middleware(async ({ ctx, next }) => {
    const now = Date.now();
    // Hybrid IP+userId keying. When ctx.userId is non-null (the bearer
    // verified), each authed user gets their own counter — closes the
    // co-NAT counter-inflation + denial-of-service vectors from the M5
    // round-3 leftovers (#2 + #6 in TYRION_BUILD_QUEUE.md). When userId
    // is null (anonymous traffic, e.g. pre-sign-in auth.session polling,
    // anonymous tribes.list reads), it falls back to the legacy
    // IP-keyed shape — byte-identical key string, pinned by a dedicated
    // test in rate-limit.test.ts.
    const key = hybridPublicKey(procedure, ctx.userId, ctx.clientIpCidr, PUBLIC_WINDOW_SEC, now);
    const result = await checkAndIncrementSingle(
      ctx.redis,
      key,
      opts.perMin,
      PUBLIC_WINDOW_SEC,
      /* failOpen */ true,
    );
    if (result.redisDown) {
      console.warn(
        JSON.stringify({
          event: 'rate_limit.redis_down',
          tier: 'pub',
          procedure,
          posture: 'fail-open',
        }),
      );
      return next();
    }
    if (!result.allowed) {
      throw new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: 'Rate limit exceeded.',
        cause: new RateLimitCause(result.retryAfterSec),
      });
    }
    return next();
  });
}

// ---------------------------------------------------------------------------
// Fastify outer-hook helper — IP-keyed global ceiling above the tRPC tiers.
// Imported from server.ts. Lives here so the Lua + helpers stay in one
// file.
// ---------------------------------------------------------------------------

/**
 * Run the global-ceiling check for an arriving HTTP request. Returns
 * `{ allowed: true }` on success; `{ allowed: false, status: 429 }` on
 * deny. Redis-down → fail-OPEN (allowed=true) with a structured log;
 * Fastify outer hook is defense-in-depth above the tier middleware, not
 * the primary gate.
 *
 * `nowMs` parameter allows deterministic testing; production passes
 * `Date.now()`.
 *
 * Why IP-only (not hybrid IP+userId): this helper runs from Fastify's
 * `onRequest` hook BEFORE the tRPC plugin builds the per-request
 * context. The bearer token hasn't been verified yet at this layer —
 * there is no `ctx.userId` to switch on. Doing a second JWT verify here
 * would duplicate the per-request cost that `buildContext` already pays
 * a few microseconds later. The outer hook keeps the legacy IP-keyed
 * shape (and a global 1200/min ceiling that's generous enough that
 * co-NAT inflation is not the load-bearing concern at this layer);
 * co-NAT mitigation lives one layer down in `publicLimit`, which DOES
 * have `ctx.userId` and switches via `hybridPublicKey()`.
 */
export async function checkGlobalOuterHook(opts: {
  redis: RedisClient;
  ipCidr: string;
  perMin: number;
  nowMs?: number;
}): Promise<SingleGateResult> {
  const now = opts.nowMs ?? Date.now();
  const key = publicKey(GLOBAL_PROCEDURE_NAME, opts.ipCidr, GLOBAL_WINDOW_SEC, now);
  const result = await checkAndIncrementSingle(
    opts.redis,
    key,
    opts.perMin,
    GLOBAL_WINDOW_SEC,
    /* failOpen */ true,
  );
  if (result.redisDown) {
    console.warn(
      JSON.stringify({
        event: 'rate_limit.redis_down',
        tier: 'global',
        posture: 'fail-open',
      }),
    );
  }
  return result;
}

/**
 * Mutation-burst Fastify hook. Caps POST /trpc/* requests to
 * MUTATION_BURST_PER_MIN (10/min) keyed on the normalised IP /24.
 * CLAUDE.md pre-launch TODO: "10 mutations/min keyed on ctx.userId
 * (fallback IP)". The Fastify layer runs before tRPC builds context,
 * so `ctx.userId` is not yet available at this hook — IP-keyed IS the
 * fallback-IP branch of the user's spec; the per-procedure
 * `mutationLimit` middleware tightens by userId above this floor.
 *
 * Separate counter namespace (`__mutation__`) so this budget never
 * shares a Redis key with the global outer-hook (`__global__`) or the
 * auth-session cap (`__auth_session__`).
 */
export async function checkMutationBurstHook(opts: {
  redis: RedisClient;
  ipCidr: string;
  perMin: number;
  /**
   * Batch depth — how many mutations this single request is executing.
   * A tRPC POST batched over N procedures (`/trpc/a,b,c`) runs N
   * mutations under one HTTP request; passing N here makes the IP
   * floor count the batch atomically so a single batched request can
   * no longer deplete the 10/min floor at 1-per-call. Defaults to 1.
   * Values below 1 are clamped by the Lua step.
   */
  count?: number;
  nowMs?: number;
}): Promise<SingleGateResult> {
  const now = opts.nowMs ?? Date.now();
  // Tier-local window constant so a future DDoS-window tuning on
  // GLOBAL_WINDOW_SEC does not silently widen the mutation burst
  // window. (CI security-reviewer PR #276 LOW.)
  const key = publicKey('__mutation__', opts.ipCidr, MUTATION_WINDOW_SEC, now);
  const result = await checkAndIncrementSingle(
    opts.redis,
    key,
    opts.perMin,
    MUTATION_WINDOW_SEC,
    /* failOpen */ true,
    opts.count ?? 1,
  );
  if (result.redisDown) {
    console.warn(
      JSON.stringify({
        event: 'rate_limit.redis_down',
        tier: 'mutation_burst',
        posture: 'fail-open',
      }),
    );
  }
  return result;
}

/**
 * Auth-session Fastify hook. Caps /trpc/auth.session requests to
 * AUTH_SESSION_PER_MIN (60/min) keyed on the normalised IP /24.
 * CLAUDE.md pre-launch TODO: "60 req/min per IP on /trpc/auth.session".
 * The per-procedure `publicLimit` middleware DOES hybrid-key (userId
 * when authed, IP when anon); this Fastify-level check runs BEFORE
 * context is built and is strictly IP-keyed to cover the pre-sign-in
 * polling case specifically.
 *
 * Separate counter namespace (`__auth_session__`).
 */
export async function checkAuthSessionHook(opts: {
  redis: RedisClient;
  ipCidr: string;
  perMin: number;
  nowMs?: number;
}): Promise<SingleGateResult> {
  const now = opts.nowMs ?? Date.now();
  // Tier-local window constant (same shape as publicLimit uses) so
  // a future DDoS-window tuning on GLOBAL_WINDOW_SEC does not silently
  // widen the auth-session window. (CI security-reviewer PR #276 LOW.)
  const key = publicKey('__auth_session__', opts.ipCidr, PUBLIC_WINDOW_SEC, now);
  const result = await checkAndIncrementSingle(
    opts.redis,
    key,
    opts.perMin,
    PUBLIC_WINDOW_SEC,
    /* failOpen */ true,
  );
  if (result.redisDown) {
    console.warn(
      JSON.stringify({
        event: 'rate_limit.redis_down',
        tier: 'auth_session',
        posture: 'fail-open',
      }),
    );
  }
  return result;
}

// The previous `export const __internals = {...}` lived here. It moved
// to `rate-limit.internal.ts` to keep the Lua scripts and key builders
// out of `rate-limit.ts`'s public surface (PR #56 r2 security-reviewer
// L-internals). Test files import the fixture surface from
// `rate-limit.internal.ts` directly.
