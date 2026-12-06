import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __testing, dropPublishHandler } from '../../src/jobs/drop-publish.js';
import type { ScheduledJobRow } from '../../src/jobs/scheduler.js';
import type { Logger } from '../../src/logger.js';
import type { ServiceClient } from '../../src/supabase.js';

const {
  selectDropFromPool,
  decideCurationMode,
  todayDropAtEt,
  DOMINANCE_RATIO,
  sidesBalanced,
  isStaleQuestion,
  clusterOutletsSatisfyS3,
  collectAllowlistedOutletUrls,
  SIDE_PARITY_MIN_RATIO,
} = __testing;

// ---------------------------------------------------------------------------
// Pure selection logic
// ---------------------------------------------------------------------------

interface MinimalCandidate {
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
  // PR C — added so dropPublishHandler can enforce S3.
  evidence_tier: 'primary' | 'direct' | 'reputable';
  outlet_type: 'news' | 'commentary' | null;
  global_event_id: string | null;
}

function cand(overrides: Partial<MinimalCandidate>): MinimalCandidate {
  return {
    id: overrides.id ?? 'c-1',
    source_provider: 'congress',
    source_category: 'congress',
    source_title: 'Senate passes HR-1234 52-48',
    source_url: 'https://www.congress.gov/bill/118hr1234',
    source_host: 'congress.gov',
    source_published_at: null,
    summary: null,
    dedup_cluster_id: 'cluster-A',
    rank_score: 3.0,
    evidence_tier: 'primary',
    outlet_type: null,
    global_event_id: null,
    ...overrides,
  };
}

describe('selectDropFromPool — blocked-cluster mechanic', () => {
  it('returns null on an empty pool', () => {
    expect(selectDropFromPool({ candidates: [], blockedClusters: new Set() })).toBeNull();
  });

  it('picks the top candidate when no clusters are blocked', () => {
    const pool = [
      cand({ id: 'a', dedup_cluster_id: 'A', rank_score: 5.0 }),
      cand({ id: 'b', dedup_cluster_id: 'B', rank_score: 3.0 }),
    ];
    const result = selectDropFromPool({ candidates: pool, blockedClusters: new Set() });
    expect(result?.chosen.id).toBe('a');
    expect(result?.runnerUp?.id).toBe('b');
    expect(result?.blockExhausted).toBe(false);
  });

  it('skips a blocked top candidate, picks next unblocked (no score-dominance override)', () => {
    // Cluster A is dominant (score 100) but blocked from 3-day repeat.
    // Cluster B at score 1.0 wins because A is excluded.
    const pool = [
      cand({ id: 'a1', dedup_cluster_id: 'A', rank_score: 100.0 }),
      cand({ id: 'b1', dedup_cluster_id: 'B', rank_score: 1.0 }),
    ];
    const result = selectDropFromPool({
      candidates: pool,
      blockedClusters: new Set(['A']),
    });
    expect(result?.chosen.id).toBe('b1');
    expect(result?.blockExhausted).toBe(false);
  });

  it('runner-up is the top candidate in a DIFFERENT cluster (not just next in rank)', () => {
    // Two candidates share cluster A (top two by raw score). The
    // runner-up should be the cluster B candidate, not the second
    // A-candidate — same cluster = same story = invalid comparison.
    const pool = [
      cand({ id: 'a1', dedup_cluster_id: 'A', rank_score: 5.0 }),
      cand({ id: 'a2', dedup_cluster_id: 'A', rank_score: 4.5 }),
      cand({ id: 'b1', dedup_cluster_id: 'B', rank_score: 2.0 }),
    ];
    const result = selectDropFromPool({ candidates: pool, blockedClusters: new Set() });
    expect(result?.chosen.id).toBe('a1');
    expect(result?.runnerUp?.id).toBe('b1');
  });

  it('block-exhausted: every cluster blocked → publish absolute top, flag block_exhausted', () => {
    // §5 contract: never skip a day. When all candidates fall in
    // blocked clusters, we still publish the strongest one and stamp
    // block_exhausted=true for ops visibility.
    const pool = [
      cand({ id: 'a1', dedup_cluster_id: 'A', rank_score: 5.0 }),
      cand({ id: 'b1', dedup_cluster_id: 'B', rank_score: 3.0 }),
    ];
    const result = selectDropFromPool({
      candidates: pool,
      blockedClusters: new Set(['A', 'B']),
    });
    expect(result?.chosen.id).toBe('a1');
    expect(result?.blockExhausted).toBe(true);
  });

  it('single-cluster pool: no runner-up (null)', () => {
    const pool = [
      cand({ id: 'a1', dedup_cluster_id: 'A', rank_score: 5.0 }),
      cand({ id: 'a2', dedup_cluster_id: 'A', rank_score: 3.0 }),
    ];
    const result = selectDropFromPool({ candidates: pool, blockedClusters: new Set() });
    expect(result?.chosen.id).toBe('a1');
    expect(result?.runnerUp).toBeNull();
  });

  it('defensively re-sorts the input by rank_score desc', () => {
    // Caller passes unordered; the selector must not trust order.
    const pool = [
      cand({ id: 'low', dedup_cluster_id: 'A', rank_score: 1.0 }),
      cand({ id: 'high', dedup_cluster_id: 'B', rank_score: 5.0 }),
    ];
    const result = selectDropFromPool({ candidates: pool, blockedClusters: new Set() });
    expect(result?.chosen.id).toBe('high');
  });
});

// ---------------------------------------------------------------------------
// Confidence threshold (the auto_dominant gate)
// ---------------------------------------------------------------------------

describe('decideCurationMode — confidence threshold', () => {
  it('auto_dominant when chosen > 2× runner-up (strict inequality)', () => {
    expect(decideCurationMode({ chosenScore: 3.01, runnerUpScore: 1.5 })).toBe('auto_dominant');
  });

  it('auto_fallback_no_channel when chosen = 2× runner-up (boundary not dominant)', () => {
    expect(decideCurationMode({ chosenScore: 3.0, runnerUpScore: 1.5 })).toBe(
      'auto_fallback_no_channel',
    );
  });

  it('auto_fallback_no_channel when tight spread', () => {
    expect(decideCurationMode({ chosenScore: 2.0, runnerUpScore: 1.9 })).toBe(
      'auto_fallback_no_channel',
    );
  });

  it('auto_dominant when no runner-up exists', () => {
    // Single-cluster pool — nothing to compare against; treat as dominant.
    expect(decideCurationMode({ chosenScore: 5.0, runnerUpScore: null })).toBe('auto_dominant');
  });

  it('auto_dominant when runner-up score is zero (division-by-zero guard)', () => {
    expect(decideCurationMode({ chosenScore: 5.0, runnerUpScore: 0 })).toBe('auto_dominant');
  });

  it('DOMINANCE_RATIO is exactly 2.0 (founder-call lock)', () => {
    expect(DOMINANCE_RATIO).toBe(2.0);
  });
});

// ---------------------------------------------------------------------------
// todayDropAtEt — 20:00 ET anchor
// ---------------------------------------------------------------------------

describe('todayDropAtEt — 20:00 ET anchor (§5 never-move-the-time)', () => {
  it('summer (EDT, UTC-4): 20:00 ET = 00:00Z next day', () => {
    // 2026-06-16 noon UTC = 2026-06-16 08:00 EDT. Today's drop = 20:00 EDT = 2026-06-17 00:00Z.
    const summerNoonUtc = new Date('2026-06-16T12:00:00Z');
    expect(todayDropAtEt(summerNoonUtc)).toBe('2026-06-17T00:00:00.000Z');
  });

  it('winter (EST, UTC-5): 20:00 ET = 01:00Z next day', () => {
    // 2026-01-15 noon UTC = 2026-01-15 07:00 EST. Today's drop = 20:00 EST = 2026-01-16 01:00Z.
    const winterNoonUtc = new Date('2026-01-15T12:00:00Z');
    expect(todayDropAtEt(winterNoonUtc)).toBe('2026-01-16T01:00:00.000Z');
  });
});

// ---------------------------------------------------------------------------
// Handler — DB integration via a fake supabase
// ---------------------------------------------------------------------------

interface RecentDrop {
  dedup_cluster_id: string | null;
  is_drop: boolean;
  drop_at: string;
}

interface GdeltClusterRow {
  global_event_id: string;
  best_news_url: string | null;
  best_news_host: string | null;
  drop_published_at: string | null;
}

interface GdeltOutletRow {
  global_event_id: string;
  url: string;
  host: string;
  outlet_type: 'news' | 'commentary' | null;
}

interface FakeState {
  candidates: MinimalCandidate[];
  recentDrops: RecentDrop[];
  newsTopicInserts: Record<string, unknown>[];
  candidateUpdates: { filter: Record<string, unknown>; patch: Record<string, unknown> }[];
  payloadUpdates: { id: string; patch: Record<string, unknown> }[];
  insertError: { message: string } | null;
  nextNewsTopicId: string;
  // Fact-check enqueue state — populated when the rewrite produces a claim.
  factCheckClaimUpserts: Record<string, unknown>[];
  factCheckClaims: { id: string; dedup_hash: string }[];
  factCheckJobInserts: Record<string, unknown>[];
  factCheckJobInsertError: { code?: string; message: string } | null;
  nextFactCheckClaimId: string;
  // PR C: gdelt_event_cluster + gdelt_event_cluster_outlet fixtures used
  // when a reputable-tier candidate triggers a text-fetch lookup.
  clusterRows?: GdeltClusterRow[];
  outletRows?: GdeltOutletRow[];
  // PR C: record stamp_cluster_drop_published calls so tests can assert
  // the stamp side-effect on a published reputable Drop.
  stampCalls?: { p_global_event_id: string; p_at: string }[];
  // PR C: optionally force the stamp RPC to return false (already
  // stamped) or an error path.
  stampReturn?: boolean;
  // Operator-pick path fixtures.
  shadowRow?: {
    drop_date: string;
    operator_pick_candidate_id: string | null;
    operator_picked_at: string | null;
    operator_notes: string | null;
    operator_skipped: boolean;
  } | null;
  pickSourceCalls?: { p_drop_date: string; p_pick_source: string }[];
  heatScoreById?: Record<string, number | null>;
}

function buildSupabase(state: FakeState): ServiceClient {
  const rpcImpl = (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ data: unknown; error: { message: string } | null }> => {
    if (name === 'pick_drop_eligible_candidates') {
      // Default commentary gate matches the SQL default (false): drop
      // commentary-outlet candidates unless the test asks for them.
      const includeCommentary = args.p_commentary_as_drop_candidate === true;
      const filtered = state.candidates.filter((c) =>
        includeCommentary ? true : c.outlet_type !== 'commentary',
      );
      // RPC returns rank-ordered; mirror the SQL `order by rank_score
      // desc nulls last` by rank_score desc so the handler can
      // re-sort defensively.
      const ordered = [...filtered].sort((a, b) => b.rank_score - a.rank_score);
      return Promise.resolve({ data: ordered, error: null });
    }
    if (name === 'stamp_cluster_drop_published') {
      const geid = args.p_global_event_id as string;
      const at = (args.p_at as string | undefined) ?? new Date().toISOString();
      (state.stampCalls ??= []).push({ p_global_event_id: geid, p_at: at });
      return Promise.resolve({ data: state.stampReturn ?? true, error: null });
    }
    if (name === 'record_drop_pick_source') {
      (state.pickSourceCalls ??= []).push({
        p_drop_date: args.p_drop_date as string,
        p_pick_source: args.p_pick_source as string,
      });
      return Promise.resolve({ data: null, error: null });
    }
    return Promise.resolve({ data: null, error: { message: `unknown rpc: ${name}` } });
  };
  const fromImpl = (table: string) => ({
    select(_cols: string) {
      const handler = {
        _isNull: [] as string[],
        _isNotNull: [] as string[],
        _eq: [] as { col: string; val: unknown }[],
        _gte: [] as { col: string; val: unknown }[],
        _in: [] as { col: string; vals: unknown[] }[],
        _limit: Number.POSITIVE_INFINITY,
        eq(col: string, val: unknown) {
          this._eq.push({ col, val });
          return this;
        },
        in(col: string, vals: unknown[]) {
          this._in.push({ col, vals });
          return this;
        },
        is(col: string, val: unknown) {
          if (val === null) this._isNull.push(col);
          return this;
        },
        not(col: string, _op: string, val: unknown) {
          if (val === null) this._isNotNull.push(col);
          return this;
        },
        gte(col: string, val: unknown) {
          this._gte.push({ col, val });
          return this;
        },
        order() {
          return this;
        },
        limit(n: number) {
          this._limit = n;
          return this;
        },
        single() {
          const data = this._collect();
          return Promise.resolve({ data: data[0] ?? null, error: null });
        },
        maybeSingle() {
          const data = this._collect();
          return Promise.resolve({ data: data[0] ?? null, error: null });
        },
        then(resolve: (v: { data: unknown[]; error: null }) => unknown) {
          return Promise.resolve({ data: this._collect(), error: null }).then(resolve);
        },
        _collect(): Record<string, unknown>[] {
          let rows: Record<string, unknown>[];
          if (table === 'news_topics_candidates') {
            // When filtered by id with a heat_score projection, build
            // rows from heatScoreById so the heat-top lookup can see
            // ranked scores independent from candidate-pool fields.
            const needsHeat = this._isNotNull.includes('heat_score');
            if (needsHeat && state.heatScoreById) {
              rows = state.candidates
                .filter((c) => state.heatScoreById![c.id] != null)
                .map((c) => ({ id: c.id, heat_score: state.heatScoreById![c.id] }))
                .sort((a, b) => ((b.heat_score as number) ?? 0) - ((a.heat_score as number) ?? 0));
            } else {
              rows = state.candidates as unknown as Record<string, unknown>[];
            }
          } else if (table === 'news_topics') {
            rows = state.recentDrops as unknown as Record<string, unknown>[];
          } else if (table === 'fact_check_claims') {
            rows = state.factCheckClaims as unknown as Record<string, unknown>[];
          } else if (table === 'gdelt_event_cluster') {
            rows = (state.clusterRows ?? []) as unknown as Record<string, unknown>[];
          } else if (table === 'gdelt_event_cluster_outlet') {
            rows = (state.outletRows ?? []) as unknown as Record<string, unknown>[];
          } else if (table === 'drop_shadow_log') {
            rows = (state.shadowRow ? [state.shadowRow] : []) as unknown as Record<
              string,
              unknown
            >[];
          } else {
            rows = [];
          }
          const filtered = rows.filter((r) => {
            for (const f of this._eq) {
              if (r[f.col] !== f.val) return false;
            }
            for (const f of this._in) {
              if (!f.vals.includes(r[f.col])) return false;
            }
            for (const c of this._isNull) {
              if (r[c] != null) return false;
            }
            for (const c of this._isNotNull) {
              if (r[c] == null) return false;
            }
            for (const f of this._gte) {
              if (r[f.col] !== undefined && String(r[f.col]) < String(f.val)) return false;
            }
            return true;
          });
          return Number.isFinite(this._limit) ? filtered.slice(0, this._limit) : filtered;
        },
      };
      return handler;
    },
    insert(row: Record<string, unknown>) {
      if (table === 'news_topics') {
        if (state.insertError) {
          return {
            select: () => ({
              single: () => Promise.resolve({ data: null, error: state.insertError }),
            }),
          };
        }
        state.newsTopicInserts.push(row);
        const id = state.nextNewsTopicId;
        return {
          select: () => ({
            single: () => Promise.resolve({ data: { id }, error: null }),
          }),
        };
      }
      if (table === 'scheduled_jobs') {
        // drop_publish enqueues fact_check rows via this path.
        if (state.factCheckJobInsertError) {
          return Promise.resolve({ error: state.factCheckJobInsertError });
        }
        state.factCheckJobInserts.push(row);
        return Promise.resolve({ error: null });
      }
      return {
        select: () => ({
          single: () => Promise.resolve({ data: null, error: null }),
        }),
      };
    },
    upsert(row: Record<string, unknown>, _opts?: unknown) {
      if (table === 'fact_check_claims') {
        const hash = row.dedup_hash as string;
        if (!state.factCheckClaims.find((c) => c.dedup_hash === hash)) {
          state.factCheckClaims.push({ id: state.nextFactCheckClaimId, dedup_hash: hash });
        }
        state.factCheckClaimUpserts.push(row);
        return Promise.resolve({ error: null });
      }
      return Promise.resolve({ error: null });
    },
    update(patch: Record<string, unknown>) {
      const filter: Record<string, unknown> = {};
      const upd = {
        eq(col: string, val: unknown) {
          filter[col] = val;
          if (table === 'news_topics_candidates') {
            state.candidateUpdates.push({ filter: { ...filter }, patch });
          } else if (table === 'scheduled_jobs') {
            state.payloadUpdates.push({ id: String(val), patch });
          }
          return this;
        },
        is(col: string, val: unknown) {
          filter[col] = val;
          return Promise.resolve({ error: null });
        },
      };
      return upd;
    },
  });
  return { from: fromImpl, rpc: rpcImpl } as unknown as ServiceClient;
}

function buildLogger(): Logger & { calls: { level: string; obj: Record<string, unknown> }[] } {
  const calls: { level: string; obj: Record<string, unknown> }[] = [];
  const push = (level: string) => (obj: Record<string, unknown>) => calls.push({ level, obj });
  return {
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    debug: push('debug'),
    calls,
  };
}

function row(): ScheduledJobRow {
  return {
    id: 'job-1',
    job_type: 'drop_publish',
    idempotency_key: '2026-06-16',
    target_user_id: null,
    payload: { emitted_at_et: '2026-06-16 20:00:00' },
    status: 'processing',
    attempts: 1,
    max_attempts: 5,
    available_at: new Date().toISOString(),
    locked_at: new Date().toISOString(),
    locked_by: 'workers-test',
    last_error: null,
    processed_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

describe('dropPublishHandler', () => {
  it('empty pool: logs no_candidates, makes no inserts', async () => {
    const state: FakeState = {
      candidates: [],
      recentDrops: [],
      newsTopicInserts: [],
      candidateUpdates: [],
      payloadUpdates: [],
      insertError: null,
      nextNewsTopicId: 'nt-1',
      factCheckClaimUpserts: [],
      factCheckClaims: [],
      factCheckJobInserts: [],
      factCheckJobInsertError: null,
      nextFactCheckClaimId: 'fc-1',
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    await dropPublishHandler(row(), { supabase, logger });
    expect(state.newsTopicInserts).toHaveLength(0);
    expect(logger.calls.find((c) => c.obj.event === 'drop_publish.no_candidates')).toBeDefined();
  });

  it('happy path: picks top, inserts news_topics with verbatim source_title, stamps outcome', async () => {
    const state: FakeState = {
      candidates: [
        cand({ id: 'a', dedup_cluster_id: 'A', rank_score: 5.0 }),
        cand({
          id: 'b',
          dedup_cluster_id: 'B',
          rank_score: 1.0,
          source_title: 'CDC reports low flu',
        }),
      ],
      recentDrops: [],
      newsTopicInserts: [],
      candidateUpdates: [],
      payloadUpdates: [],
      insertError: null,
      nextNewsTopicId: 'nt-1',
      factCheckClaimUpserts: [],
      factCheckClaims: [],
      factCheckJobInserts: [],
      factCheckJobInsertError: null,
      nextFactCheckClaimId: 'fc-1',
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    await dropPublishHandler(row(), { supabase, logger });

    expect(state.newsTopicInserts).toHaveLength(1);
    const insert = state.newsTopicInserts[0]!;
    expect(insert.is_drop).toBe(true);
    expect(insert.headline).toBe('Senate passes HR-1234 52-48'); // verbatim — LLM rewrite lands in next commit
    expect(insert.source_title).toBe('Senate passes HR-1234 52-48');
    expect(insert.dedup_cluster_id).toBe('A');
    expect(insert.curation_mode).toBe('auto_dominant'); // 5.0 > 2×1.0
    expect(insert.primary_source_url).toBe('https://www.congress.gov/bill/118hr1234');
    expect(insert.is_block_exhausted).toBe(false);

    const outcomeLog = logger.calls.find((c) => c.obj.event === 'drop_publish.complete');
    expect(outcomeLog?.obj.chosen_cluster_id).toBe('A');
    expect(outcomeLog?.obj.curation_mode).toBe('auto_dominant');
    expect(outcomeLog?.obj.block_exhausted).toBe(false);
  });

  it('honors 3-day cluster block: skips top-ranked blocked cluster for lower-ranked unblocked', async () => {
    const state: FakeState = {
      candidates: [
        cand({ id: 'a', dedup_cluster_id: 'A', rank_score: 100.0 }),
        cand({ id: 'b', dedup_cluster_id: 'B', rank_score: 1.0, source_title: 'CDC report' }),
      ],
      // Cluster A was the Drop yesterday → blocked from today.
      recentDrops: [{ dedup_cluster_id: 'A', is_drop: true, drop_at: new Date().toISOString() }],
      newsTopicInserts: [],
      candidateUpdates: [],
      payloadUpdates: [],
      insertError: null,
      nextNewsTopicId: 'nt-1',
      factCheckClaimUpserts: [],
      factCheckClaims: [],
      factCheckJobInserts: [],
      factCheckJobInsertError: null,
      nextFactCheckClaimId: 'fc-1',
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    await dropPublishHandler(row(), { supabase, logger });

    expect(state.newsTopicInserts).toHaveLength(1);
    expect(state.newsTopicInserts[0]!.dedup_cluster_id).toBe('B');
    expect(state.newsTopicInserts[0]!.headline).toBe('CDC report');
  });

  it('tight spread (chosen ≤ 2× runner-up): curation_mode=auto_fallback_no_channel', async () => {
    const state: FakeState = {
      candidates: [
        cand({ id: 'a', dedup_cluster_id: 'A', rank_score: 2.0 }),
        cand({ id: 'b', dedup_cluster_id: 'B', rank_score: 1.5, source_title: 'Bls jobs' }),
      ],
      recentDrops: [],
      newsTopicInserts: [],
      candidateUpdates: [],
      payloadUpdates: [],
      insertError: null,
      nextNewsTopicId: 'nt-1',
      factCheckClaimUpserts: [],
      factCheckClaims: [],
      factCheckJobInserts: [],
      factCheckJobInsertError: null,
      nextFactCheckClaimId: 'fc-1',
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    await dropPublishHandler(row(), { supabase, logger });
    expect(state.newsTopicInserts[0]!.curation_mode).toBe('auto_fallback_no_channel');
  });

  it('block-exhausted: every cluster blocked → publishes top anyway with block_exhausted=true', async () => {
    const state: FakeState = {
      candidates: [
        cand({ id: 'a', dedup_cluster_id: 'A', rank_score: 5.0 }),
        cand({ id: 'b', dedup_cluster_id: 'B', rank_score: 3.0, source_title: 'Other story' }),
      ],
      recentDrops: [
        { dedup_cluster_id: 'A', is_drop: true, drop_at: new Date().toISOString() },
        { dedup_cluster_id: 'B', is_drop: true, drop_at: new Date().toISOString() },
      ],
      newsTopicInserts: [],
      candidateUpdates: [],
      payloadUpdates: [],
      insertError: null,
      nextNewsTopicId: 'nt-1',
      factCheckClaimUpserts: [],
      factCheckClaims: [],
      factCheckJobInserts: [],
      factCheckJobInsertError: null,
      nextFactCheckClaimId: 'fc-1',
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    await dropPublishHandler(row(), { supabase, logger });

    expect(state.newsTopicInserts).toHaveLength(1);
    expect(state.newsTopicInserts[0]!.dedup_cluster_id).toBe('A');
    expect(state.newsTopicInserts[0]!.is_block_exhausted).toBe(true);
    const outcomeLog = logger.calls.find((c) => c.obj.event === 'drop_publish.complete');
    expect(outcomeLog?.obj.block_exhausted).toBe(true);
  });

  it('marks every candidate in the chosen cluster as selected', async () => {
    const state: FakeState = {
      candidates: [cand({ id: 'a', dedup_cluster_id: 'A', rank_score: 5.0 })],
      recentDrops: [],
      newsTopicInserts: [],
      candidateUpdates: [],
      payloadUpdates: [],
      insertError: null,
      nextNewsTopicId: 'nt-1',
      factCheckClaimUpserts: [],
      factCheckClaims: [],
      factCheckJobInserts: [],
      factCheckJobInsertError: null,
      nextFactCheckClaimId: 'fc-1',
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    await dropPublishHandler(row(), { supabase, logger });
    // candidateUpdates should record the cluster-A selected_at flip.
    const flip = state.candidateUpdates.find(
      (u) => u.filter.dedup_cluster_id === 'A' && u.patch.selected_at !== undefined,
    );
    expect(flip).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// LLM rewrite + auto-fact-check enqueue
// ---------------------------------------------------------------------------

import type { invoke as fabricInvoke } from '@diktat/ai-fabric';

/** Default empty A4 output: posture=single_sided with empty for_summary,
 *  which the handler treats as "could not neutralize" and persists null. */
const EMPTY_EXPLAINER = {
  for_summary: '',
  against_summary: '',
  source_url: '',
  posture: 'single_sided' as const,
};

/** Default debate payload spread onto every rewrite-task invoke mock
 *  so existing tests continue to publish (the §12-§14 debate gate
 *  expects all four fields present). Tests exercising the gate itself
 *  override these explicitly. Attribution clauses name real holders
 *  (Sen. Schumer / Sen. McConnell) and the shorts contain no quotation
 *  marks — satisfying §14's attribution and no-fabricated-quotes
 *  contract against any candidate.source_title. */
interface DebateFields {
  debate_question: string;
  debate_context: string;
  debate_for_short: string;
  debate_against_short: string;
}
const VALID_DEBATE_FIELDS: DebateFields = {
  debate_question: 'Should Congress pass HR-1234?',
  debate_context: 'HR-1234 passed the Senate 52-48 on Tuesday; it heads to the House this week.',
  debate_for_short:
    'Senate Democrats and Sen. Schumer argue the bill fixes core infrastructure gaps.',
  debate_against_short:
    'Senate Republicans and Sen. McConnell oppose it as unfunded federal overreach.',
};

/** Build a fake fabric invoke that routes by `task`. Default A4 output
 *  is empty (handler → null fact_explainer); override with
 *  `explainer` when a test wants to exercise the happy path. Rewrite
 *  output is merged with VALID_DEBATE_FIELDS so pre-debate-gate tests
 *  continue to pass; overrides on debate_* fields come through verbatim. */
function fakeInvoke(
  rewriteOutput: { headline: string; summary: string; claim: string } & Partial<DebateFields>,
  explainerOutput: typeof EMPTY_EXPLAINER = EMPTY_EXPLAINER,
): typeof fabricInvoke {
  return (async (req: { task: string }) => {
    const output =
      req.task === 'topic_fact_explainer'
        ? explainerOutput
        : { ...VALID_DEBATE_FIELDS, ...rewriteOutput };
    return {
      output,
      provider: 'anthropic' as const,
      model: 'claude-sonnet-4-6',
      task: req.task as 'drop_headline_rewrite',
      usd: 0.002,
      latencyMs: 250,
      routeDecision: { primary: 'anthropic' as const, model: 'claude-sonnet-4-6', fallbacks: [] },
    };
  }) as unknown as typeof fabricInvoke;
}

function rewriteState(): FakeState {
  return {
    candidates: [cand({ id: 'a', dedup_cluster_id: 'A', rank_score: 5.0 })],
    recentDrops: [],
    newsTopicInserts: [],
    candidateUpdates: [],
    payloadUpdates: [],
    insertError: null,
    nextNewsTopicId: 'nt-1',
    factCheckClaimUpserts: [],
    factCheckClaims: [],
    factCheckJobInserts: [],
    factCheckJobInsertError: null,
    nextFactCheckClaimId: 'fc-1',
  };
}

describe('dropPublishHandler — LLM rewrite + fact-check enqueue', () => {
  // Fact-check enqueue is gated behind FACT_CHECK_ENABLED env flag
  // (defaults off pre-launch). These tests exercise the gated-ON path;
  // the dedicated "flag off" describe below exercises the kill-switch.
  beforeEach(() => {
    vi.stubEnv('FACT_CHECK_ENABLED', 'true');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('happy path: rewritten headline lands; verbatim source_title preserved; fact-check enqueued', async () => {
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const invoke = fakeInvoke({
      headline: 'senate confirms smith 52-48',
      summary: 'Senate voted 52 to 48 to confirm Smith to Treasury.',
      claim: 'The Senate confirmed Smith by a vote of 52-48.',
    });

    await dropPublishHandler(row(), { supabase, logger, invoke });

    const insert = state.newsTopicInserts[0]!;
    // Headline is the LLM-rewritten Diktat-voice version.
    expect(insert.headline).toBe('senate confirms smith 52-48');
    // source_title preserves the verbatim source title.
    expect(insert.source_title).toBe('Senate passes HR-1234 52-48');
    expect(insert.summary).toBe('Senate voted 52 to 48 to confirm Smith to Treasury.');

    // Fact-check claim upserted into fact_check_claims.
    expect(state.factCheckClaimUpserts).toHaveLength(1);
    expect(state.factCheckClaimUpserts[0]!.claim_text).toBe(
      'The Senate confirmed Smith by a vote of 52-48.',
    );
    expect(state.factCheckClaimUpserts[0]!.ref_type).toBe('news_topic');
    expect(state.factCheckClaimUpserts[0]!.ref_id).toBe('nt-1');
    expect(state.factCheckClaimUpserts[0]!.dedup_hash).toMatch(/^[0-9a-f]{64}$/);

    // scheduled_jobs row for fact_check enqueued.
    expect(state.factCheckJobInserts).toHaveLength(1);
    expect(state.factCheckJobInserts[0]!.job_type).toBe('fact_check');
    expect(state.factCheckJobInserts[0]!.idempotency_key).toMatch(/^fc-1:\d{4}-\d{2}-\d{2}$/);

    const outcomeLog = logger.calls.find((c) => c.obj.event === 'drop_publish.complete');
    expect(outcomeLog?.obj.headline_rewritten).toBe(true);
    expect(outcomeLog?.obj.fact_check_enqueued).toBe(true);
  });

  it('LLM returns empty headline → falls back to source_title verbatim; no fact-check', async () => {
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    // Per the drop-headline.ts prompt: "Empty output preferred to a
    // slanted rewrite." Returning empty headline is a contract-compliant
    // way for the model to say "I cannot satisfy all constraints."
    const invoke = fakeInvoke({ headline: '', summary: '', claim: '' });

    await dropPublishHandler(row(), { supabase, logger, invoke });

    expect(state.newsTopicInserts[0]!.headline).toBe('Senate passes HR-1234 52-48');
    expect(state.newsTopicInserts[0]!.source_title).toBe('Senate passes HR-1234 52-48');
    // No claim → no fact-check.
    expect(state.factCheckClaimUpserts).toHaveLength(0);
    expect(state.factCheckJobInserts).toHaveLength(0);

    const outcomeLog = logger.calls.find((c) => c.obj.event === 'drop_publish.complete');
    expect(outcomeLog?.obj.headline_rewritten).toBe(false);
    expect(outcomeLog?.obj.fact_check_enqueued).toBe(false);
  });

  it('no deps.invoke configured → fall back to source_title; no fact-check; warn logged', async () => {
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();

    // No `invoke` in HandlerDeps — workers boot path may not always
    // resolve the ai-fabric (e.g., in a misconfigured env). The handler
    // degrades gracefully.
    await dropPublishHandler(row(), { supabase, logger });

    expect(state.newsTopicInserts[0]!.headline).toBe('Senate passes HR-1234 52-48');
    expect(state.factCheckJobInserts).toHaveLength(0);
    expect(
      logger.calls.find(
        (c) => c.obj.event === 'drop_publish.rewrite_skipped' && c.obj.reason === 'no_invoke',
      ),
    ).toBeDefined();
  });

  it('LLM invoke throws → fall back to source_title; warn logged; news_topics still landed', async () => {
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const invoke = (async () => {
      throw new Error('model 503');
    }) as unknown as typeof fabricInvoke;

    await dropPublishHandler(row(), { supabase, logger, invoke });

    expect(state.newsTopicInserts).toHaveLength(1);
    expect(state.newsTopicInserts[0]!.headline).toBe('Senate passes HR-1234 52-48');
    expect(logger.calls.find((c) => c.obj.event === 'drop_publish.rewrite_failed')).toBeDefined();
  });

  it('LLM invoke throws WITH alerter wired → Telegram alert fires with 1-hour dedup', async () => {
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const invoke = (async () => {
      throw new Error('[openai] all providers exhausted');
    }) as unknown as typeof fabricInvoke;
    const alertCalls: Array<{
      severity: string;
      title: string;
      detail: string;
      opts: { dedupKey?: string; dedupTtlMs?: number } | undefined;
    }> = [];
    const alerter = {
      enabled: true,
      alert: async (
        severity: string,
        title: string,
        detail: string,
        opts: { dedupKey?: string; dedupTtlMs?: number } | undefined,
      ) => {
        alertCalls.push({ severity, title, detail, opts });
      },
    };

    await dropPublishHandler(row(), {
      supabase,
      logger,
      invoke,
      alerter: alerter as unknown as Parameters<typeof dropPublishHandler>[1]['alerter'],
    });

    // Publish still succeeded (graceful degradation).
    expect(state.newsTopicInserts).toHaveLength(1);
    // Warn log fired as before.
    expect(logger.calls.find((c) => c.obj.event === 'drop_publish.rewrite_failed')).toBeDefined();
    // AND a Telegram alert fires with 1-hour per-task dedup. A4 adds a
    // second alert when the fact-explainer invoke also throws — both
    // valid, both deduped per task. Filter by title to pin the
    // rewrite-specific alert shape.
    const rewriteAlert = alertCalls.find((a) => a.title === 'drop_publish rewrite_failed');
    expect(rewriteAlert).toBeDefined();
    expect(rewriteAlert!.severity).toBe('error');
    expect(rewriteAlert!.opts?.dedupKey).toBe('ai:rewrite_failed:drop_headline_rewrite');
    expect(rewriteAlert!.opts?.dedupTtlMs).toBe(60 * 60_000);
  });

  it('no alerter wired → rewrite_failed does not throw (fire-and-forget)', async () => {
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const invoke = (async () => {
      throw new Error('model 503');
    }) as unknown as typeof fabricInvoke;
    // No alerter in deps. The handler must not throw on the catch path.
    await expect(dropPublishHandler(row(), { supabase, logger, invoke })).resolves.toBeUndefined();
    expect(state.newsTopicInserts).toHaveLength(1);
  });

  it('rewrite OK but claim empty → headline updated; fact-check NOT enqueued', async () => {
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    // Procedural source titles (e.g. "Senate Banking Committee hearing
    // scheduled") have no fact-checkable claim. The prompt's rule 10
    // tells the model to return empty claim for such cases; the handler
    // honors that by skipping enqueue.
    const invoke = fakeInvoke({
      headline: 'senate banking hearing scheduled',
      summary: 'Hearing on the Smith nomination announced for next week.',
      claim: '',
    });

    await dropPublishHandler(row(), { supabase, logger, invoke });

    expect(state.newsTopicInserts[0]!.headline).toBe('senate banking hearing scheduled');
    expect(state.factCheckClaimUpserts).toHaveLength(0);
    expect(state.factCheckJobInserts).toHaveLength(0);
  });

  it('fact-check enqueue 23505 (same-UTC-day dup) absorbed silently', async () => {
    const state = rewriteState();
    state.factCheckJobInsertError = { code: '23505', message: 'duplicate key' };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const invoke = fakeInvoke({
      headline: 'senate confirms smith 52-48',
      summary: 'Senate confirmed Smith 52-48.',
      claim: 'Smith confirmed by 52-48 vote.',
    });

    await dropPublishHandler(row(), { supabase, logger, invoke });

    // The claim WAS upserted, but the job_insert returned 23505 — no
    // throw, no error log, just fact_check_enqueued=false telemetry.
    expect(state.factCheckClaimUpserts).toHaveLength(1);
    expect(state.factCheckJobInserts).toHaveLength(0);
    const outcomeLog = logger.calls.find((c) => c.obj.event === 'drop_publish.complete');
    expect(outcomeLog?.obj.fact_check_enqueued).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// A4 — topic_fact_explainer wiring
// ---------------------------------------------------------------------------

describe('dropPublishHandler — A4 fact explainer', () => {
  it('happy path: fact_explainer written to news_topics INSERT', async () => {
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const invoke = fakeInvoke(
      {
        headline: 'senate confirms smith 52-48',
        summary: 'Senate voted 52 to 48 to confirm Smith to Treasury.',
        claim: 'The Senate confirmed Smith by a vote of 52-48.',
      },
      {
        for_summary:
          'the senate confirmed smith with a 52-48 majority, advancing the nomination to the treasury.',
        against_summary: '',
        source_url: 'https://www.congress.gov/example',
        posture: 'single_sided',
      },
    );

    await dropPublishHandler(row(), { supabase, logger, invoke });

    const insert = state.newsTopicInserts[0]!;
    const explainer = insert.fact_explainer as {
      for_summary: string;
      against_summary: string;
      posture: string;
    };
    expect(explainer).toBeDefined();
    expect(explainer.for_summary).toMatch(/senate confirmed smith/);
    expect(explainer.posture).toBe('single_sided');
    expect(insert.fact_explainer_generated_at).not.toBeNull();
  });

  it('empty for_summary: fact_explainer persisted as null; publish still happens', async () => {
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    // Default EMPTY_EXPLAINER (overridable) has an empty for_summary.
    const invoke = fakeInvoke({
      headline: 'senate confirms smith 52-48',
      summary: 'Senate voted 52 to 48 to confirm Smith to Treasury.',
      claim: 'The Senate confirmed Smith by a vote of 52-48.',
    });

    await dropPublishHandler(row(), { supabase, logger, invoke });

    const insert = state.newsTopicInserts[0]!;
    expect(insert.fact_explainer).toBeNull();
    expect(insert.fact_explainer_generated_at).toBeNull();
    expect(
      logger.calls.find((c) => c.obj.event === 'drop_publish.fact_explainer_empty'),
    ).toBeDefined();
    // Headline rewrite still landed.
    expect(insert.headline).toBe('senate confirms smith 52-48');
  });

  it('generator throws: fact_explainer null + telegram alert fires with per-task dedup', async () => {
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const alertCalls: Array<{
      severity: string;
      title: string;
      detail: string;
      opts: { dedupKey?: string; dedupTtlMs?: number } | undefined;
    }> = [];
    const alerter = {
      enabled: true,
      alert: async (
        severity: string,
        title: string,
        detail: string,
        opts: { dedupKey?: string; dedupTtlMs?: number } | undefined,
      ) => {
        alertCalls.push({ severity, title, detail, opts });
      },
    };
    // invoke throws only on the fact-explainer task; rewrite succeeds.
    const invoke = (async (req: { task: string }) => {
      if (req.task === 'topic_fact_explainer') {
        throw new Error('model 503');
      }
      return {
        output: {
          headline: 'senate confirms smith 52-48',
          summary: 'Senate confirmed Smith 52-48.',
          claim: 'The Senate confirmed Smith by a vote of 52-48.',
          ...VALID_DEBATE_FIELDS,
        },
        provider: 'anthropic' as const,
        model: 'claude-sonnet-4-6',
        task: 'drop_headline_rewrite' as const,
        usd: 0.002,
        latencyMs: 250,
        routeDecision: { primary: 'anthropic' as const, model: 'claude-sonnet-4-6', fallbacks: [] },
      };
    }) as unknown as typeof fabricInvoke;

    await dropPublishHandler(row(), {
      supabase,
      logger,
      invoke,
      alerter: alerter as unknown as Parameters<typeof dropPublishHandler>[1]['alerter'],
    });

    // Rewrite landed; explainer null.
    const insert = state.newsTopicInserts[0]!;
    expect(insert.headline).toBe('senate confirms smith 52-48');
    expect(insert.fact_explainer).toBeNull();

    const explainerAlert = alertCalls.find((a) => a.title === 'drop_publish fact_explainer_failed');
    expect(explainerAlert).toBeDefined();
    expect(explainerAlert!.severity).toBe('error');
    expect(explainerAlert!.opts?.dedupKey).toBe('ai:failed:topic_fact_explainer');
    expect(explainerAlert!.opts?.dedupTtlMs).toBe(60 * 60_000);
  });

  it('no invoke in deps: fact_explainer skipped (null); drop still publishes with raw title path', async () => {
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    // No invoke — exercises BOTH rewrite_skipped + fact_explainer_skipped.
    await dropPublishHandler(row(), { supabase, logger });

    const insert = state.newsTopicInserts[0]!;
    expect(insert.fact_explainer).toBeNull();
    expect(insert.fact_explainer_generated_at).toBeNull();
    expect(
      logger.calls.find(
        (c) =>
          c.obj.event === 'drop_publish.fact_explainer_skipped' && c.obj.reason === 'no_invoke',
      ),
    ).toBeDefined();
  });

  it('BOTH rewrite + explainer throw (credit-exhausted shape): Drop still publishes on raw title + null explainer + ai_fail_open log', async () => {
    // Simulates the Anthropic-paused scenario the operator cares about
    // tonight: both AI calls throw a provider-exhausted error. Drop
    // MUST still publish with source.title verbatim + fact_explainer
    // = null, and the handler emits a single `drop_publish.ai_fail_open`
    // event so the operator can grep for it in prod logs.
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const alertCalls: Array<{
      severity: string;
      title: string;
      detail: string;
      opts: { dedupKey?: string; dedupTtlMs?: number } | undefined;
    }> = [];
    const alerter = {
      enabled: true,
      alert: async (
        severity: string,
        title: string,
        detail: string,
        opts: { dedupKey?: string; dedupTtlMs?: number } | undefined,
      ) => {
        alertCalls.push({ severity, title, detail, opts });
      },
    };
    const creditError = new Error('[anthropic] all providers exhausted (credit balance too low)');
    const invoke = (async () => {
      throw creditError;
    }) as unknown as typeof fabricInvoke;

    await dropPublishHandler(row(), {
      supabase,
      logger,
      invoke,
      alerter: alerter as unknown as Parameters<typeof dropPublishHandler>[1]['alerter'],
    });

    // The Drop LANDED despite both AI calls failing.
    expect(state.newsTopicInserts).toHaveLength(1);
    const insert = state.newsTopicInserts[0]!;
    // Headline is the raw source title verbatim — no AI rewrite.
    expect(insert.headline).toBe(insert.source_title);
    // Explainer section is omitted — null in the row.
    expect(insert.fact_explainer).toBeNull();
    expect(insert.fact_explainer_generated_at).toBeNull();
    // Each task's own alert fires (deduped per-task).
    expect(alertCalls.find((a) => a.title === 'drop_publish rewrite_failed')).toBeDefined();
    expect(alertCalls.find((a) => a.title === 'drop_publish fact_explainer_failed')).toBeDefined();
    // Combined signal: operator-greppable "both AI calls unavailable" log.
    const failOpen = logger.calls.find((c) => c.obj.event === 'drop_publish.ai_fail_open');
    expect(failOpen).toBeDefined();
    expect(failOpen?.obj.note).toMatch(/both drop_headline_rewrite \+ topic_fact_explainer/);
    // The handler never throws from the AI path.
    const completeLog = logger.calls.find((c) => c.obj.event === 'drop_publish.complete');
    expect(completeLog).toBeDefined();
  });

  it('ai_fail_open does NOT fire when the rewrite succeeded (one-sided failures stay per-task)', async () => {
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    // Rewrite OK; explainer throws.
    let callNo = 0;
    const invoke = (async (req: { task: string }) => {
      callNo += 1;
      if (req.task === 'topic_fact_explainer') throw new Error('[anthropic] credit cap');
      return {
        output: { headline: 'rewritten', summary: 's', claim: '', ...VALID_DEBATE_FIELDS },
        provider: 'anthropic' as const,
        model: 'claude-sonnet-4-6',
        task: req.task as 'drop_headline_rewrite',
        usd: 0.002,
        latencyMs: 250,
        routeDecision: { primary: 'anthropic' as const, model: 'claude-sonnet-4-6', fallbacks: [] },
      };
    }) as unknown as typeof fabricInvoke;

    await dropPublishHandler(row(), { supabase, logger, invoke });

    expect(callNo).toBe(2);
    expect(state.newsTopicInserts[0]!.headline).toBe('rewritten');
    const failOpen = logger.calls.find((c) => c.obj.event === 'drop_publish.ai_fail_open');
    expect(failOpen).toBeUndefined();
  });

  // The Zod schema's refine on source_url is the enforcement point;
  // the production adapter runs it via safeParse at invoke time. These
  // unit tests exercise the schema directly (the fakeInvoke above does
  // not run safeParse). PR #198 HIGH #2.
  it('factExplainerSafeParse rejects javascript: source_url', () => {
    const result = __testing.factExplainerSafeParse({
      for_summary: 'proponents argue...',
      against_summary: '',
      source_url: 'javascript:alert(1)',
      posture: 'single_sided',
    });
    expect(result.success).toBe(false);
  });

  it('factExplainerSafeParse rejects http:// source_url (https-only)', () => {
    const result = __testing.factExplainerSafeParse({
      for_summary: 'proponents argue...',
      against_summary: '',
      source_url: 'http://example.gov/plain',
      posture: 'single_sided',
    });
    expect(result.success).toBe(false);
  });

  // L2 coverage (security-reviewer PR #199 round 2) — the write-path
  // Zod schema must mirror the read-path parseFactExplainer schemes.
  // These keep the two layers from drifting.
  it('factExplainerSafeParse rejects data: source_url', () => {
    const result = __testing.factExplainerSafeParse({
      for_summary: 'proponents argue...',
      against_summary: '',
      source_url: 'data:text/html,<script>alert(1)</script>',
      posture: 'single_sided',
    });
    expect(result.success).toBe(false);
  });

  it('factExplainerSafeParse rejects protocol-relative source_url', () => {
    const result = __testing.factExplainerSafeParse({
      for_summary: 'proponents argue...',
      against_summary: '',
      source_url: '//example.gov',
      posture: 'single_sided',
    });
    expect(result.success).toBe(false);
  });

  it('factExplainerSafeParse rejects NBSP-prefixed https URL', () => {
    const result = __testing.factExplainerSafeParse({
      for_summary: 'proponents argue...',
      against_summary: '',
      source_url: ' https://example.gov',
      posture: 'single_sided',
    });
    expect(result.success).toBe(false);
  });

  // L1 (round 2): scheme-only `https://` has 8 chars, no host.
  // Satisfies startsWith but fails the min-length-11 guard.
  it('factExplainerSafeParse rejects scheme-only https:// (no host)', () => {
    const result = __testing.factExplainerSafeParse({
      for_summary: 'proponents argue...',
      against_summary: '',
      source_url: 'https://',
      posture: 'single_sided',
    });
    expect(result.success).toBe(false);
  });

  it('factExplainerSafeParse accepts empty source_url (empty-escape-hatch path)', () => {
    const result = __testing.factExplainerSafeParse({
      for_summary: 'proponents argue...',
      against_summary: '',
      source_url: '',
      posture: 'single_sided',
    });
    expect(result.success).toBe(true);
  });

  it('factExplainerSafeParse accepts https source_url', () => {
    const result = __testing.factExplainerSafeParse({
      for_summary: 'proponents argue...',
      against_summary: '',
      source_url: 'https://www.congress.gov/example',
      posture: 'single_sided',
    });
    expect(result.success).toBe(true);
  });

  // Round 3 — security-reviewer PR #199 MEDIUM + INFO coverage.
  // Locks in the `new RegExp(string)` form of sanitizeClaimContextField
  // + the widened codepoint set (U+200B-U+200F zero-widths, U+2028-U+2029
  // LS/PS, U+FEFF BOM) that round 1 missed via a literal-char regex.
  describe('sanitizeClaimContextField — round 3 bidi + widened invisible coverage', () => {
    const { sanitizeClaimContextField } = __testing;

    it.each([
      ['bidi override U+202E (RLO)', '‮'],
      ['bidi isolate U+2066 (LRI)', '⁦'],
      ['bidi isolate U+2069 (PDI)', '⁩'],
      ['zero-width space U+200B', '​'],
      ['zero-width non-joiner U+200C', '‌'],
      ['LRM U+200E', '‎'],
      ['line separator U+2028', ' '],
      ['paragraph separator U+2029', ' '],
      ['BOM U+FEFF', '﻿'],
    ])('strips %s and collapses to a single space', (_label, cp) => {
      const out = sanitizeClaimContextField(`alpha${cp}beta`);
      expect(out).not.toContain(cp);
      expect(out).toBe('alpha beta');
    });

    it('strips Unicode tag block (U+E0040) via surrogate-pair match', () => {
      const tagChar = String.fromCharCode(0xdb40, 0xdc40);
      const out = sanitizeClaimContextField(`alpha${tagChar}beta`);
      expect(out).not.toContain(tagChar);
    });

    it('still enforces the 2000-char length cap', () => {
      const out = sanitizeClaimContextField('x'.repeat(5000));
      expect(out.length).toBe(2000);
    });

    it('collapses runs of whitespace to a single space + trims', () => {
      expect(sanitizeClaimContextField('  a  \n  b  ')).toBe('a b');
    });
  });

  it('contested posture: full both-sides payload persisted', async () => {
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const invoke = fakeInvoke(
      {
        headline: 'sec proposes custody rules for crypto assets',
        summary: 'SEC proposed a tailored custody framework for crypto assets held by advisers.',
        claim: 'The SEC proposed custody rules for crypto assets.',
      },
      {
        for_summary:
          'proponents argue the rules close a long-standing gap in how registered advisers safeguard digital assets, protecting retail investors.',
        against_summary:
          'opponents argue the rules impose costly compliance burdens on smaller advisers and reduce access to a legitimate asset class.',
        source_url: 'https://www.sec.gov/example',
        posture: 'contested',
      },
    );

    await dropPublishHandler(row(), { supabase, logger, invoke });

    const explainer = state.newsTopicInserts[0]!.fact_explainer as {
      for_summary: string;
      against_summary: string;
      posture: string;
    };
    expect(explainer.posture).toBe('contested');
    expect(explainer.for_summary.length).toBeGreaterThan(0);
    expect(explainer.against_summary.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Pre-launch kill-switch: FACT_CHECK_ENABLED env flag
// ---------------------------------------------------------------------------
// Fact-check is hidden pre-launch, and its orchestrator does NOT try/catch
// the ai-fabric invoke — a stray enqueue dead-letters jobs and burns spend.
// The handler gates enqueue behind FACT_CHECK_ENABLED === 'true', defaulting
// OFF so a non-empty claim never reaches the queue until the operator flips
// the flag at deploy time.

describe('dropPublishHandler — FACT_CHECK_ENABLED kill-switch', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('flag unset: non-empty claim does NOT enqueue; drop still publishes with headline + source_title', async () => {
    vi.stubEnv('FACT_CHECK_ENABLED', '');
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const invoke = fakeInvoke({
      headline: 'senate confirms smith 52-48',
      summary: 'Senate voted 52 to 48 to confirm Smith to Treasury.',
      claim: 'The Senate confirmed Smith by a vote of 52-48.',
    });

    await dropPublishHandler(row(), { supabase, logger, invoke });

    // Publish still succeeded — the gate only governs the fact-check
    // enqueue side-effect, not the Drop itself.
    expect(state.newsTopicInserts[0]!.headline).toBe('senate confirms smith 52-48');
    // Fact-check pipeline NEVER touched: no claim upsert, no job insert.
    expect(state.factCheckClaimUpserts).toHaveLength(0);
    expect(state.factCheckJobInserts).toHaveLength(0);

    // Observability: the gate fired a structured log so prod can see
    // which Drops would have fact-checked when the flag flips.
    const gateLog = logger.calls.find((c) => c.obj.event === 'drop_publish.fact_check_gated_off');
    expect(gateLog).toBeDefined();
    expect(gateLog!.obj.reason).toBe('FACT_CHECK_ENABLED !== true');

    // Outcome telemetry still reports fact_check_enqueued=false.
    const outcomeLog = logger.calls.find((c) => c.obj.event === 'drop_publish.complete');
    expect(outcomeLog?.obj.fact_check_enqueued).toBe(false);
  });

  it('flag = "false": same as unset (gated off)', async () => {
    vi.stubEnv('FACT_CHECK_ENABLED', 'false');
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const invoke = fakeInvoke({
      headline: 'treasury releases Q3 refunding schedule',
      summary: 'Treasury published the Q3 debt-issuance schedule.',
      claim: 'Treasury issued its Q3 2026 refunding plan.',
    });

    await dropPublishHandler(row(), { supabase, logger, invoke });

    expect(state.factCheckClaimUpserts).toHaveLength(0);
    expect(state.factCheckJobInserts).toHaveLength(0);
    expect(
      logger.calls.find((c) => c.obj.event === 'drop_publish.fact_check_gated_off'),
    ).toBeDefined();
  });

  it('flag = "1": does NOT enable (must be literal "true")', async () => {
    // The gate is a strict equality on the string "true"; anything else
    // keeps the kill-switch engaged. This prevents accidental misconfig
    // like FACT_CHECK_ENABLED=1 flipping fact-check on silently.
    vi.stubEnv('FACT_CHECK_ENABLED', '1');
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const invoke = fakeInvoke({
      headline: 'bls publishes september cpi report',
      summary: 'BLS released the September Consumer Price Index.',
      claim: 'BLS published September 2026 CPI.',
    });

    await dropPublishHandler(row(), { supabase, logger, invoke });

    expect(state.factCheckClaimUpserts).toHaveLength(0);
    expect(state.factCheckJobInserts).toHaveLength(0);
  });

  it('empty claim: gated-off log does NOT fire (nothing to enqueue regardless)', async () => {
    vi.stubEnv('FACT_CHECK_ENABLED', '');
    const state = rewriteState();
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const invoke = fakeInvoke({
      headline: 'senate banking hearing scheduled',
      summary: 'Hearing on the Smith nomination announced for next week.',
      claim: '',
    });

    await dropPublishHandler(row(), { supabase, logger, invoke });

    expect(state.factCheckClaimUpserts).toHaveLength(0);
    expect(state.factCheckJobInserts).toHaveLength(0);
    // Empty-claim path short-circuits BEFORE the gate; no gate log.
    expect(
      logger.calls.find((c) => c.obj.event === 'drop_publish.fact_check_gated_off'),
    ).toBeUndefined();
  });
});

// =========================================================================
// PR C — S3 enforcement + reputable text wiring
// =========================================================================

/** Minimal `og:title` HTML the real fetchOgText parser accepts. */
function okHtml(title: string, description: string): string {
  return `<html><head><meta property="og:title" content="${title}"/><meta property="og:description" content="${description}"/></head><body></body></html>`;
}

function okResponse(html: string): Response {
  return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
}

function prCreputableState(opts: {
  // The chosen candidate's cluster has multiple news-type outlets.
  candidateId?: string;
  globalEventId?: string;
  bestNewsUrl?: string | null;
  bestNewsHost?: string | null;
  outlets?: GdeltOutletRow[];
}): FakeState {
  const geid = opts.globalEventId ?? 'cluster-news';
  return {
    candidates: [
      cand({
        id: opts.candidateId ?? 'rep-1',
        source_provider: 'gdelt',
        source_category: 'news',
        source_title: 'Original GDELT title',
        source_url: 'https://apnews.com/article/original',
        source_host: 'apnews.com',
        dedup_cluster_id: 'cluster-X',
        rank_score: 1.0,
        evidence_tier: 'reputable',
        outlet_type: 'news',
        global_event_id: geid,
      }),
    ],
    recentDrops: [],
    newsTopicInserts: [],
    candidateUpdates: [],
    payloadUpdates: [],
    insertError: null,
    nextNewsTopicId: 'nt-rep-1',
    factCheckClaimUpserts: [],
    factCheckClaims: [],
    factCheckJobInserts: [],
    factCheckJobInsertError: null,
    nextFactCheckClaimId: 'fc-rep-1',
    clusterRows: [
      {
        global_event_id: geid,
        best_news_url: opts.bestNewsUrl ?? null,
        best_news_host: opts.bestNewsHost ?? null,
        drop_published_at: null,
      },
    ],
    // Default cluster satisfies the S3 outlet-balance invariant: ≥2
    // allowlisted outlets from ≥2 distinct lean-groups (AP = center,
    // NPR = left). A single-outlet override via `opts.outlets` is now
    // an invariant-fail path by design — see the `s3_invariant_fail`
    // skip test below.
    outletRows: opts.outlets ?? [
      {
        global_event_id: geid,
        host: 'apnews.com',
        url: 'https://apnews.com/article/fetched',
        outlet_type: 'news',
      },
      {
        global_event_id: geid,
        host: 'npr.org',
        url: 'https://npr.org/article/fetched',
        outlet_type: 'news',
      },
    ],
    stampCalls: [],
    stampReturn: true,
  };
}

describe('dropPublishHandler — PR C: S3 enforcement + reputable text wiring', () => {
  it('reputable candidate: primary_source_url is the fetched news-type URL, not candidate.source_url', async () => {
    const state = prCreputableState({});
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const fetchMock = vi
      .fn<[string, RequestInit?], Promise<Response>>()
      .mockResolvedValue(okResponse(okHtml('Fetched Title', 'Fetched description')));

    await dropPublishHandler(row(), {
      supabase,
      logger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    expect(state.newsTopicInserts).toHaveLength(1);
    const insert = state.newsTopicInserts[0]!;
    // Not the GDELT mention URL; the fetched news-type outlet URL.
    expect(insert.primary_source_url).toBe('https://apnews.com/article/fetched');
    // source_title still holds the raw GDELT mention title for audit.
    expect(insert.source_title).toBe('Original GDELT title');
    // Headline is the fetched og:title because invoke is not supplied
    // (empty rewrite output falls back to source.title).
    expect(insert.headline).toBe('Fetched Title');
    // Summary falls back to the fetched og:description.
    expect(insert.summary).toBe('Fetched description');
    // Fetch was called on the news-type outlet URL (not commentary).
    expect(fetchMock).toHaveBeenCalled();
    const calledUrl = fetchMock.mock.calls[0]![0] as string;
    expect(calledUrl).toContain('apnews.com');
  });

  it('reputable candidate: stamp_cluster_drop_published is called with the global_event_id', async () => {
    const state = prCreputableState({ globalEventId: 'cluster-abc-123' });
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const fetchMock = vi
      .fn<[string, RequestInit?], Promise<Response>>()
      .mockResolvedValue(okResponse(okHtml('T', 'D')));

    await dropPublishHandler(row(), {
      supabase,
      logger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    expect(state.stampCalls).toEqual([
      expect.objectContaining({ p_global_event_id: 'cluster-abc-123' }),
    ]);
    const outcome = logger.calls.find((c) => c.obj.event === 'drop_publish.complete');
    expect(outcome?.obj.cluster_stamped).toBe(true);
    expect(outcome?.obj.evidence_tier).toBe('reputable');
    expect(outcome?.obj.text_fetched).toBe(true);
  });

  it('primary candidate: no cluster lookup, no fetch, no stamp call', async () => {
    const state: FakeState = {
      candidates: [
        cand({
          id: 'prim-1',
          source_provider: 'sec',
          source_category: 'sec_filings',
          source_url: 'https://www.sec.gov/pr/x',
          source_host: 'sec.gov',
          dedup_cluster_id: 'cluster-sec',
          rank_score: 2.0,
          evidence_tier: 'primary',
          outlet_type: null,
          global_event_id: null,
        }),
      ],
      recentDrops: [],
      newsTopicInserts: [],
      candidateUpdates: [],
      payloadUpdates: [],
      insertError: null,
      nextNewsTopicId: 'nt-prim-1',
      factCheckClaimUpserts: [],
      factCheckClaims: [],
      factCheckJobInserts: [],
      factCheckJobInsertError: null,
      nextFactCheckClaimId: 'fc-prim-1',
      clusterRows: [],
      outletRows: [],
      stampCalls: [],
      stampReturn: true,
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const fetchMock = vi.fn<[string, RequestInit?], Promise<Response>>();

    await dropPublishHandler(row(), {
      supabase,
      logger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.stampCalls).toEqual([]);
    expect(state.newsTopicInserts[0]!.primary_source_url).toBe('https://www.sec.gov/pr/x');
    const outcome = logger.calls.find((c) => c.obj.event === 'drop_publish.complete');
    expect(outcome?.obj.evidence_tier).toBe('primary');
    expect(outcome?.obj.text_fetched).toBe(false);
    expect(outcome?.obj.cluster_stamped).toBe(false);
  });

  it('reputable candidate yielding no readable text: walks to next eligible candidate', async () => {
    const state: FakeState = {
      candidates: [
        cand({
          id: 'rep-fail',
          source_provider: 'gdelt',
          source_category: 'news',
          source_url: 'https://apnews.com/article/bad',
          source_host: 'apnews.com',
          dedup_cluster_id: 'cluster-fail',
          rank_score: 2.0,
          evidence_tier: 'reputable',
          outlet_type: 'news',
          global_event_id: 'cluster-fail',
        }),
        cand({
          id: 'prim-fallback',
          source_provider: 'sec',
          source_category: 'sec_filings',
          source_url: 'https://www.sec.gov/pr/fallback',
          source_host: 'sec.gov',
          dedup_cluster_id: 'cluster-sec-fallback',
          rank_score: 1.0,
          evidence_tier: 'primary',
          outlet_type: null,
          global_event_id: null,
        }),
      ],
      recentDrops: [],
      newsTopicInserts: [],
      candidateUpdates: [],
      payloadUpdates: [],
      insertError: null,
      nextNewsTopicId: 'nt-fallback',
      factCheckClaimUpserts: [],
      factCheckClaims: [],
      factCheckJobInserts: [],
      factCheckJobInsertError: null,
      nextFactCheckClaimId: 'fc-fb',
      clusterRows: [
        {
          global_event_id: 'cluster-fail',
          best_news_url: null,
          best_news_host: null,
          drop_published_at: null,
        },
      ],
      // Two-outlet cluster so the S3 invariant passes at publish time —
      // the fetch failure is the gate under test, not the S3 gate.
      outletRows: [
        {
          global_event_id: 'cluster-fail',
          host: 'apnews.com',
          url: 'https://apnews.com/article/dead',
          outlet_type: 'news',
        },
        {
          global_event_id: 'cluster-fail',
          host: 'npr.org',
          url: 'https://npr.org/article/dead',
          outlet_type: 'news',
        },
      ],
      stampCalls: [],
      stampReturn: true,
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    // Every fetch 500s → fetchOgText returns null → walk to next.
    const fetchMock = vi
      .fn<[string, RequestInit?], Promise<Response>>()
      .mockResolvedValue(new Response('', { status: 500 }));

    await dropPublishHandler(row(), {
      supabase,
      logger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    // Walked past the reputable candidate; published the primary fallback.
    expect(state.newsTopicInserts).toHaveLength(1);
    expect(state.newsTopicInserts[0]!.primary_source_url).toBe('https://www.sec.gov/pr/fallback');
    expect(state.stampCalls).toEqual([]); // primary → no stamp
    const skipLog = logger.calls.find(
      (c) => c.obj.event === 'drop_publish.candidate_skip' && c.obj.reason === 'text_fetch_failed',
    );
    expect(skipLog).toBeDefined();
    expect(skipLog?.obj.candidateId).toBe('rep-fail');
  });

  it('all eligible candidates fail text-fetch: stamps no_candidates and inserts nothing', async () => {
    const state = prCreputableState({});
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const fetchMock = vi
      .fn<[string, RequestInit?], Promise<Response>>()
      .mockResolvedValue(new Response('', { status: 500 }));

    await dropPublishHandler(row(), {
      supabase,
      logger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    expect(state.newsTopicInserts).toEqual([]);
    expect(state.stampCalls).toEqual([]);
    const payloadStamp = state.payloadUpdates.find(
      (p) => (p.patch.payload as Record<string, unknown> | undefined)?.no_candidates === true,
    );
    expect(payloadStamp).toBeDefined();
  });

  it('commentary candidate: dropped by RPC default (p_commentary_as_drop_candidate=false)', async () => {
    const state: FakeState = {
      candidates: [
        // A commentary-outlet candidate; RPC default excludes it.
        cand({
          id: 'comm-1',
          source_provider: 'gdelt',
          source_category: 'news',
          source_url: 'https://motherjones.com/x',
          source_host: 'motherjones.com',
          dedup_cluster_id: 'cluster-comm',
          rank_score: 5.0,
          evidence_tier: 'reputable',
          outlet_type: 'commentary',
          global_event_id: 'cluster-comm',
        }),
        // A primary that should win in commentary's absence.
        cand({
          id: 'prim-2',
          source_provider: 'sec',
          source_category: 'sec_filings',
          source_url: 'https://www.sec.gov/pr/y',
          source_host: 'sec.gov',
          dedup_cluster_id: 'cluster-sec-y',
          rank_score: 0.5,
          evidence_tier: 'primary',
          outlet_type: null,
          global_event_id: null,
        }),
      ],
      recentDrops: [],
      newsTopicInserts: [],
      candidateUpdates: [],
      payloadUpdates: [],
      insertError: null,
      nextNewsTopicId: 'nt-comm-exclude',
      factCheckClaimUpserts: [],
      factCheckClaims: [],
      factCheckJobInserts: [],
      factCheckJobInsertError: null,
      nextFactCheckClaimId: 'fc-exc',
      clusterRows: [],
      outletRows: [],
      stampCalls: [],
      stampReturn: true,
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();

    await dropPublishHandler(row(), { supabase, logger });

    expect(state.newsTopicInserts).toHaveLength(1);
    // Commentary never surfaces as the published source.
    expect(state.newsTopicInserts[0]!.primary_source_url).toBe('https://www.sec.gov/pr/y');
    expect(state.newsTopicInserts[0]!.source_title).not.toContain('motherjones');
  });
});

// ---------------------------------------------------------------------------
// HEAT_ENABLED — operator pick / skip / heat fallthrough / wrong-day guard
// ---------------------------------------------------------------------------

function etYMD(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function baseOperatorState(opts: {
  candidates?: MinimalCandidate[];
  shadowRow?: FakeState['shadowRow'];
  heatScoreById?: Record<string, number | null>;
}): FakeState {
  return {
    candidates: opts.candidates ?? [],
    recentDrops: [],
    newsTopicInserts: [],
    candidateUpdates: [],
    payloadUpdates: [],
    insertError: null,
    nextNewsTopicId: 'nt-op',
    factCheckClaimUpserts: [],
    factCheckClaims: [],
    factCheckJobInserts: [],
    factCheckJobInsertError: null,
    nextFactCheckClaimId: 'fc-op',
    shadowRow: opts.shadowRow ?? null,
    pickSourceCalls: [],
    heatScoreById: opts.heatScoreById,
  };
}

describe('dropPublishHandler — HEAT_ENABLED operator-pick path', () => {
  beforeEach(() => {
    vi.stubEnv('HEAT_ENABLED', 'true');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('operator_skipped=true → no Drop, pick_source=skip recorded, logs operator_skip', async () => {
    const today = etYMD(new Date());
    const state = baseOperatorState({
      candidates: [cand({ id: 'a', dedup_cluster_id: 'A', rank_score: 5.0 })],
      shadowRow: {
        drop_date: today,
        operator_pick_candidate_id: null,
        operator_picked_at: new Date().toISOString(),
        operator_notes: 'telegram: skip',
        operator_skipped: true,
      },
    });
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    await dropPublishHandler(row(), { supabase, logger });

    expect(state.newsTopicInserts).toHaveLength(0);
    expect(state.pickSourceCalls).toEqual([{ p_drop_date: today, p_pick_source: 'skip' }]);
    expect(logger.calls.find((c) => c.obj.event === 'drop_publish.operator_skip')).toBeDefined();
  });

  it('operator pick on eligible top-5 candidate → that cluster is the Drop, pick_source=operator', async () => {
    const today = etYMD(new Date());
    const state = baseOperatorState({
      candidates: [
        // Walker would pick A (rank 100); operator overrides to B.
        cand({ id: 'a', dedup_cluster_id: 'A', rank_score: 100.0, source_title: 'Walker pick' }),
        cand({ id: 'b', dedup_cluster_id: 'B', rank_score: 1.0, source_title: 'Operator pick' }),
      ],
      shadowRow: {
        drop_date: today,
        operator_pick_candidate_id: 'b',
        operator_picked_at: new Date().toISOString(),
        operator_notes: 'telegram: top5_candidate',
        operator_skipped: false,
      },
    });
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    await dropPublishHandler(row(), { supabase, logger });

    expect(state.newsTopicInserts).toHaveLength(1);
    expect(state.newsTopicInserts[0]!.dedup_cluster_id).toBe('B');
    expect(state.newsTopicInserts[0]!.source_title).toBe('Operator pick');
    expect(state.pickSourceCalls).toEqual([{ p_drop_date: today, p_pick_source: 'operator' }]);
    const outcomeLog = logger.calls.find((c) => c.obj.event === 'drop_publish.complete');
    expect(outcomeLog?.obj.pick_source).toBe('operator');
  });

  it('operator pick on a non-eligible candidate id → alert fires + falls through to heat #1', async () => {
    const today = etYMD(new Date());
    const state = baseOperatorState({
      candidates: [
        cand({ id: 'a', dedup_cluster_id: 'A', rank_score: 2.0, source_title: 'Heat winner' }),
        cand({ id: 'b', dedup_cluster_id: 'B', rank_score: 5.0, source_title: 'Rank winner' }),
      ],
      heatScoreById: { a: 99.0, b: 1.0 },
      shadowRow: {
        drop_date: today,
        operator_pick_candidate_id: 'ghost-not-in-pool',
        operator_picked_at: new Date().toISOString(),
        operator_notes: 'telegram: top5_candidate',
        operator_skipped: false,
      },
    });
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const alertCalls: Array<{ title: string; detail: string }> = [];
    const alerter = {
      enabled: true,
      alert: async (_sev: string, title: string, detail: string) => {
        alertCalls.push({ title, detail });
      },
    };

    await dropPublishHandler(row(), {
      supabase,
      logger,
      alerter: alerter as unknown as Parameters<typeof dropPublishHandler>[1]['alerter'],
    });

    expect(alertCalls.some((a) => a.title === "drop_publish operator pick isn't debatable")).toBe(
      true,
    );
    // Heat #1 is candidate 'a' (heat_score 99). It gets the Drop.
    expect(state.newsTopicInserts).toHaveLength(1);
    expect(state.newsTopicInserts[0]!.dedup_cluster_id).toBe('A');
    expect(state.pickSourceCalls).toEqual([{ p_drop_date: today, p_pick_source: 'heat' }]);
  });

  it('no pick + heat scores present → heat #1 wins, pick_source=heat', async () => {
    const today = etYMD(new Date());
    const state = baseOperatorState({
      candidates: [
        // Rank would pick B (5.0). Heat picks A (heat_score 99).
        cand({ id: 'a', dedup_cluster_id: 'A', rank_score: 1.0, source_title: 'Heat winner' }),
        cand({ id: 'b', dedup_cluster_id: 'B', rank_score: 5.0, source_title: 'Rank winner' }),
      ],
      heatScoreById: { a: 99.0, b: 1.0 },
      shadowRow: {
        drop_date: today,
        operator_pick_candidate_id: null,
        operator_picked_at: null,
        operator_notes: null,
        operator_skipped: false,
      },
    });
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    await dropPublishHandler(row(), { supabase, logger });

    expect(state.newsTopicInserts[0]!.dedup_cluster_id).toBe('A');
    expect(state.pickSourceCalls).toEqual([{ p_drop_date: today, p_pick_source: 'heat' }]);
  });

  it('no pick + no heat scores → walker fallback, pick_source=walker', async () => {
    const today = etYMD(new Date());
    const state = baseOperatorState({
      candidates: [
        cand({ id: 'a', dedup_cluster_id: 'A', rank_score: 3.0, source_title: 'Walker A' }),
        cand({ id: 'b', dedup_cluster_id: 'B', rank_score: 1.0 }),
      ],
      // No heat scores.
      shadowRow: null,
    });
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    await dropPublishHandler(row(), { supabase, logger });

    expect(state.newsTopicInserts[0]!.dedup_cluster_id).toBe('A');
    expect(state.pickSourceCalls).toEqual([{ p_drop_date: today, p_pick_source: 'walker' }]);
  });

  it('shadow row drop_date != today → ignored, falls through to walker', async () => {
    const today = etYMD(new Date());
    const state = baseOperatorState({
      candidates: [
        cand({ id: 'a', dedup_cluster_id: 'A', rank_score: 5.0, source_title: 'Walker A' }),
        cand({ id: 'b', dedup_cluster_id: 'B', rank_score: 1.0 }),
      ],
      // Shadow row exists but for yesterday — operator_pick must NOT drive today.
      shadowRow: {
        drop_date: '2020-01-01',
        operator_pick_candidate_id: 'b',
        operator_picked_at: new Date().toISOString(),
        operator_notes: 'telegram: top5_candidate',
        operator_skipped: false,
      },
    });
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    await dropPublishHandler(row(), { supabase, logger });

    expect(state.newsTopicInserts[0]!.dedup_cluster_id).toBe('A');
    expect(state.pickSourceCalls).toEqual([{ p_drop_date: today, p_pick_source: 'walker' }]);
  });
});

describe("dropPublishHandler — HEAT_ENABLED=false keeps today's behavior", () => {
  it('ignores a pending operator pick when flag is unset, falls through to walker without stamping pick_source', async () => {
    const state = baseOperatorState({
      candidates: [
        cand({ id: 'a', dedup_cluster_id: 'A', rank_score: 100.0, source_title: 'Walker wins' }),
        cand({ id: 'b', dedup_cluster_id: 'B', rank_score: 1.0, source_title: 'Operator ignored' }),
      ],
      shadowRow: {
        drop_date: etYMD(new Date()),
        operator_pick_candidate_id: 'b',
        operator_picked_at: new Date().toISOString(),
        operator_notes: 'telegram: top5_candidate',
        operator_skipped: false,
      },
    });
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    await dropPublishHandler(row(), { supabase, logger });

    // Walker picks A (highest rank_score) as it did pre-flag.
    expect(state.newsTopicInserts[0]!.dedup_cluster_id).toBe('A');
    // No pick_source RPC call under HEAT_ENABLED=false.
    expect(state.pickSourceCalls ?? []).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// §12-§15 question-first debate gate (unit + handler)
// ---------------------------------------------------------------------------

describe('drop-publish — §12-§15 debate gate: schema + helpers', () => {
  const {
    dropHeadlineRewriteSafeParse,
    countWords,
    truncateToWords,
    allQuotesVerbatim,
    isDebatePayloadPartial,
    normalizeQuoteChars,
    MAX_SHORT_WORDS,
    humanCandidateSkipReason,
  } = __testing;

  const BASE_OK = {
    headline: 'senate confirms smith 52-48',
    summary: 'Senate confirmed Smith 52-48 Tuesday.',
    claim: 'Senate confirmed Smith 52-48.',
    ...{
      debate_question: 'Should Smith be confirmed?',
      debate_context: 'Senate confirmed Smith 52-48 Tuesday; the vote fell on party lines.',
      debate_for_short:
        'Senate Democrats and Sen. Schumer argue Smith is qualified and should be confirmed.',
      debate_against_short:
        'Senate Republicans and Sen. McConnell oppose the nomination over sentencing record.',
    },
  };

  it('schema accepts a full valid rewrite', () => {
    const r = dropHeadlineRewriteSafeParse(BASE_OK);
    expect(r.success).toBe(true);
  });

  it('schema accepts debate_question="" (empty-gate signal)', () => {
    const r = dropHeadlineRewriteSafeParse({ ...BASE_OK, debate_question: '' });
    expect(r.success).toBe(true);
  });

  it('schema rejects debate_question of length 5 (below 10 min)', () => {
    const r = dropHeadlineRewriteSafeParse({ ...BASE_OK, debate_question: 'Hi?' });
    expect(r.success).toBe(false);
  });

  it('schema rejects debate_question not ending in "?"', () => {
    const r = dropHeadlineRewriteSafeParse({
      ...BASE_OK,
      debate_question: 'Should Smith be confirmed',
    });
    expect(r.success).toBe(false);
  });

  it('schema rejects debate_question > 100 chars', () => {
    const r = dropHeadlineRewriteSafeParse({
      ...BASE_OK,
      debate_question: 'Should ' + 'the Senate pass this bill '.repeat(5) + '?',
    });
    expect(r.success).toBe(false);
  });

  it('schema rejects debate_context > 160 chars', () => {
    const r = dropHeadlineRewriteSafeParse({
      ...BASE_OK,
      debate_context: 'x'.repeat(161),
    });
    expect(r.success).toBe(false);
  });

  it('schema rejects angle brackets in any debate field', () => {
    for (const field of [
      'debate_question',
      'debate_context',
      'debate_for_short',
      'debate_against_short',
    ] as const) {
      const r = dropHeadlineRewriteSafeParse({ ...BASE_OK, [field]: 'bad <script>' });
      expect(r.success).toBe(false);
    }
  });

  it('countWords handles empty, single, multi-space, and leading/trailing whitespace', () => {
    expect(countWords('')).toBe(0);
    expect(countWords('   ')).toBe(0);
    expect(countWords('one')).toBe(1);
    expect(countWords('one  two')).toBe(2);
    expect(countWords('  one two three  ')).toBe(3);
  });

  it('truncateToWords clips at the word boundary', () => {
    expect(truncateToWords('one two three four five', 3)).toBe('one two three');
    expect(truncateToWords('one two three', 10)).toBe('one two three');
  });

  it('MAX_SHORT_WORDS is 20 per the §14 spec', () => {
    expect(MAX_SHORT_WORDS).toBe(20);
  });

  it('allQuotesVerbatim passes when quoted fragment appears verbatim in the source', () => {
    const src = 'Sen. Schumer said the bill is "absolutely vital for jobs" on Tuesday.';
    const short = 'Schumer called it "absolutely vital for jobs".';
    expect(allQuotesVerbatim(short, src)).toBe(true);
  });

  it('allQuotesVerbatim rejects a fabricated quote not in the source', () => {
    const src = 'Sen. Schumer said the bill is a good idea.';
    const short = 'Schumer called it "a disaster for workers".';
    expect(allQuotesVerbatim(short, src)).toBe(false);
  });

  it('allQuotesVerbatim normalizes smart quotes to ASCII before comparing', () => {
    const src = 'Schumer said "critical for jobs" on Tuesday.';
    const short = 'Schumer called it “critical for jobs” Tuesday.';
    expect(allQuotesVerbatim(short, src)).toBe(true);
  });

  it('allQuotesVerbatim ignores <3-char quoted fragments (stylistic letters)', () => {
    const src = 'The bill passed on a 52-48 vote.';
    const short = "Senate Democrats and Sen. Schumer argue it's a core investment.";
    expect(allQuotesVerbatim(short, src)).toBe(true);
  });

  it('isDebatePayloadPartial: false when all four present', () => {
    expect(isDebatePayloadPartial(BASE_OK)).toBe(false);
  });

  it('isDebatePayloadPartial: false when debate_question is empty (all-four-empty contract)', () => {
    expect(isDebatePayloadPartial({ ...BASE_OK, debate_question: '', debate_context: '' })).toBe(
      false,
    );
  });

  it('isDebatePayloadPartial: true when debate_question present but a short is empty', () => {
    expect(isDebatePayloadPartial({ ...BASE_OK, debate_against_short: '' })).toBe(true);
  });

  it('isDebatePayloadPartial: true when debate_question present but context is empty', () => {
    expect(isDebatePayloadPartial({ ...BASE_OK, debate_context: '' })).toBe(true);
  });

  it('humanCandidateSkipReason has copy for every CandidateSkipReason', () => {
    for (const reason of [
      'no_global_event_id',
      'text_fetch_failed',
      'rewrite_failed',
      'no_fair_question',
      'partial_debate_payload',
      'fabricated_quotes',
    ] as const) {
      const text = humanCandidateSkipReason(reason);
      expect(typeof text).toBe('string');
      expect(text.length).toBeGreaterThan(5);
    }
  });

  it('normalizeQuoteChars folds U+201C / U+201D / U+2018 / U+2019 to ASCII', () => {
    expect(normalizeQuoteChars('“hi”')).toBe('"hi"');
    expect(normalizeQuoteChars('‘hi’')).toBe("'hi'");
  });
});

describe('dropPublishHandler — §12-§15 debate gate: walker fall-through', () => {
  beforeEach(() => {
    vi.stubEnv('HEAT_ENABLED', 'true');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function makeDebateRewrite(partial: Partial<DebateFields>) {
    return {
      headline: 'senate passes hr-1234 52-48',
      summary: 'Senate passed HR-1234 52-48 Tuesday.',
      claim: 'Senate passed HR-1234 52-48.',
      ...VALID_DEBATE_FIELDS,
      ...partial,
    };
  }

  /** Invoke mock that returns a different rewrite per candidate id,
   *  read from candidate.source_title (the fake harness carries it
   *  through to the user prompt verbatim). Explainer always empty. */
  function perTitleInvoke(
    byTitle: Record<string, ReturnType<typeof makeDebateRewrite>>,
  ): typeof fabricInvoke {
    return (async (req: { task: string; user: string }) => {
      if (req.task === 'topic_fact_explainer') {
        return {
          output: EMPTY_EXPLAINER,
          provider: 'anthropic' as const,
          model: 'claude-sonnet-4-6',
          task: req.task,
          usd: 0,
          latencyMs: 1,
          routeDecision: {
            primary: 'anthropic' as const,
            model: 'claude-sonnet-4-6',
            fallbacks: [],
          },
        };
      }
      const match = Object.keys(byTitle).find((title) => req.user.includes(title));
      const output = match ? byTitle[match]! : makeDebateRewrite({ debate_question: '' });
      return {
        output,
        provider: 'anthropic' as const,
        model: 'claude-sonnet-4-6',
        task: req.task,
        usd: 0.002,
        latencyMs: 100,
        routeDecision: { primary: 'anthropic' as const, model: 'claude-sonnet-4-6', fallbacks: [] },
      };
    }) as unknown as typeof fabricInvoke;
  }

  it('empty debate_question on top candidate: walker falls through to next, question_skip logged, next candidate publishes', async () => {
    const state: FakeState = {
      candidates: [
        cand({
          id: 'a',
          dedup_cluster_id: 'A',
          rank_score: 5.0,
          source_title: 'Celebrity wedding of the decade',
        }),
        cand({
          id: 'b',
          dedup_cluster_id: 'B',
          rank_score: 3.0,
          source_title: 'Senate passes HR-1234 52-48',
        }),
      ],
      recentDrops: [],
      newsTopicInserts: [],
      candidateUpdates: [],
      payloadUpdates: [],
      insertError: null,
      nextNewsTopicId: 'nt-1',
      factCheckClaimUpserts: [],
      factCheckClaims: [],
      factCheckJobInserts: [],
      factCheckJobInsertError: null,
      nextFactCheckClaimId: 'fc-1',
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const invoke = perTitleInvoke({
      'Celebrity wedding of the decade': makeDebateRewrite({
        debate_question: '',
        debate_context: '',
        debate_for_short: '',
        debate_against_short: '',
      }),
      'Senate passes HR-1234 52-48': makeDebateRewrite({}),
    });
    await dropPublishHandler(row(), { supabase, logger, invoke });

    expect(state.newsTopicInserts).toHaveLength(1);
    expect(state.newsTopicInserts[0]!.dedup_cluster_id).toBe('B');
    expect(state.newsTopicInserts[0]!.debate_question).toBe(VALID_DEBATE_FIELDS.debate_question);
    const questionSkip = logger.calls.find(
      (c) => c.obj.event === 'drop_publish.question_skip' && c.obj.reason === 'no_fair_question',
    );
    expect(questionSkip).toBeDefined();
    expect(questionSkip?.obj.candidateId).toBe('a');
  });

  it('every candidate returns empty question: no insert, no_candidates stamped, day skipped', async () => {
    const state: FakeState = {
      candidates: [
        cand({ id: 'a', dedup_cluster_id: 'A', rank_score: 5.0, source_title: 'Pop concert tour' }),
        cand({ id: 'b', dedup_cluster_id: 'B', rank_score: 3.0, source_title: 'Sports draft' }),
      ],
      recentDrops: [],
      newsTopicInserts: [],
      candidateUpdates: [],
      payloadUpdates: [],
      insertError: null,
      nextNewsTopicId: 'nt-1',
      factCheckClaimUpserts: [],
      factCheckClaims: [],
      factCheckJobInserts: [],
      factCheckJobInsertError: null,
      nextFactCheckClaimId: 'fc-1',
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const emptyEverywhere = makeDebateRewrite({
      debate_question: '',
      debate_context: '',
      debate_for_short: '',
      debate_against_short: '',
    });
    const invoke = perTitleInvoke({
      'Pop concert tour': emptyEverywhere,
      'Sports draft': emptyEverywhere,
    });
    await dropPublishHandler(row(), { supabase, logger, invoke });

    expect(state.newsTopicInserts).toEqual([]);
    const noCands = state.payloadUpdates.find(
      (p) => (p.patch.payload as Record<string, unknown> | undefined)?.no_candidates === true,
    );
    expect(noCands).toBeDefined();
    const skipLogs = logger.calls.filter((c) => c.obj.event === 'drop_publish.question_skip');
    expect(skipLogs.length).toBeGreaterThanOrEqual(2);
  });

  it('fabricated quote on first attempt, still fabricated on retry: candidate rejected', async () => {
    const state: FakeState = {
      candidates: [
        cand({
          id: 'a',
          dedup_cluster_id: 'A',
          rank_score: 5.0,
          source_title: 'Senate passes HR-1234 52-48',
          summary: 'Clean vote on infrastructure.',
        }),
        cand({
          id: 'b',
          dedup_cluster_id: 'B',
          rank_score: 3.0,
          source_title: 'EPA finalizes clean air rule',
          summary: null,
        }),
      ],
      recentDrops: [],
      newsTopicInserts: [],
      candidateUpdates: [],
      payloadUpdates: [],
      insertError: null,
      nextNewsTopicId: 'nt-1',
      factCheckClaimUpserts: [],
      factCheckClaims: [],
      factCheckJobInserts: [],
      factCheckJobInsertError: null,
      nextFactCheckClaimId: 'fc-1',
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const fabricated = makeDebateRewrite({
      debate_for_short: 'Senate Democrats and Sen. Schumer said "a historic win for workers".',
      debate_against_short:
        'Senate Republicans and Sen. McConnell oppose the bill as a blank check.',
    });
    const invoke = perTitleInvoke({
      'Senate passes HR-1234 52-48': fabricated,
      'EPA finalizes clean air rule': makeDebateRewrite({}),
    });
    await dropPublishHandler(row(), { supabase, logger, invoke });

    expect(state.newsTopicInserts).toHaveLength(1);
    expect(state.newsTopicInserts[0]!.dedup_cluster_id).toBe('B');
    const skipLog = logger.calls.find(
      (c) => c.obj.event === 'drop_publish.candidate_skip' && c.obj.reason === 'fabricated_quotes',
    );
    expect(skipLog).toBeDefined();
  });

  it('over-20-word short on first attempt, under on retry: no truncate needed, retry value used', async () => {
    const state: FakeState = {
      candidates: [
        cand({
          id: 'a',
          dedup_cluster_id: 'A',
          rank_score: 5.0,
          source_title: 'Senate passes HR-1234 52-48',
          summary: 'Vote on infrastructure.',
        }),
      ],
      recentDrops: [],
      newsTopicInserts: [],
      candidateUpdates: [],
      payloadUpdates: [],
      insertError: null,
      nextNewsTopicId: 'nt-1',
      factCheckClaimUpserts: [],
      factCheckClaims: [],
      factCheckJobInserts: [],
      factCheckJobInsertError: null,
      nextFactCheckClaimId: 'fc-1',
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    let call = 0;
    const invoke = (async (req: { task: string }) => {
      if (req.task === 'topic_fact_explainer') {
        return {
          output: EMPTY_EXPLAINER,
          provider: 'anthropic' as const,
          model: 'claude-sonnet-4-6',
          task: req.task,
          usd: 0,
          latencyMs: 1,
          routeDecision: {
            primary: 'anthropic' as const,
            model: 'claude-sonnet-4-6',
            fallbacks: [],
          },
        };
      }
      call += 1;
      const over = call === 1;
      return {
        output: makeDebateRewrite({
          debate_for_short: over
            ? 'Senate Democrats and Sen. Schumer argue this historic bill delivers overdue federal investment in roads bridges transit housing water and broadband nationwide.'
            : 'Senate Democrats and Sen. Schumer argue the bill fixes core infrastructure gaps.',
        }),
        provider: 'anthropic' as const,
        model: 'claude-sonnet-4-6',
        task: req.task,
        usd: 0.002,
        latencyMs: 100,
        routeDecision: { primary: 'anthropic' as const, model: 'claude-sonnet-4-6', fallbacks: [] },
      };
    }) as unknown as typeof fabricInvoke;

    await dropPublishHandler(row(), { supabase, logger, invoke });
    expect(call).toBe(2);
    const stored = state.newsTopicInserts[0]!.debate_for_short as string;
    expect(stored.split(/\s+/).length).toBeLessThanOrEqual(20);
    expect(stored).toContain('Sen. Schumer');
  });

  it('over-20-word short on BOTH attempts: truncated at word boundary', async () => {
    const state: FakeState = {
      candidates: [
        cand({
          id: 'a',
          dedup_cluster_id: 'A',
          rank_score: 5.0,
          source_title: 'EPA finalizes clean air rule',
          summary: null,
        }),
      ],
      recentDrops: [],
      newsTopicInserts: [],
      candidateUpdates: [],
      payloadUpdates: [],
      insertError: null,
      nextNewsTopicId: 'nt-1',
      factCheckClaimUpserts: [],
      factCheckClaims: [],
      factCheckJobInserts: [],
      factCheckJobInsertError: null,
      nextFactCheckClaimId: 'fc-1',
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    // Both sides over the 20-word cap AND length-balanced within 30%
    // so the §14 parity check passes and the truncation gate is what
    // trims the output. A single over-length side opposite a short
    // one now skips as `imbalanced_sides` — that path is covered by
    // its own test below.
    const stillOver = makeDebateRewrite({
      debate_for_short:
        'Senate Democrats and Sen. Schumer argue this historic bill delivers overdue federal investment in roads bridges transit housing water and broadband nationwide.',
      debate_against_short:
        'Senate Republicans and Sen. McConnell argue this unfunded federal spending expands overreach into state transportation policy without any credible offset or budget discipline.',
    });
    const invoke = perTitleInvoke({ 'EPA finalizes clean air rule': stillOver });
    await dropPublishHandler(row(), { supabase, logger, invoke });
    const stored = state.newsTopicInserts[0]!.debate_for_short as string;
    const words = stored.split(/\s+/);
    expect(words.length).toBe(20);
    // First 20 words of the model output, boundary-clipped.
    expect(words[0]).toBe('Senate');
    expect(words[words.length - 1]).toBe('and');
  });

  it('operator pick with empty debate_question: Telegram alert body carries the reason, falls through to heat', async () => {
    const todayISO = etYMD(new Date());
    const state = baseOperatorState({
      candidates: [
        cand({
          id: 'op',
          dedup_cluster_id: 'OP',
          rank_score: 2.0,
          source_title: 'Celebrity wedding of the decade',
        }),
        cand({
          id: 'heat1',
          dedup_cluster_id: 'HEAT',
          rank_score: 1.0,
          source_title: 'Senate passes HR-1234 52-48',
        }),
      ],
      heatScoreById: { heat1: 99.0, op: 1.0 },
      shadowRow: {
        drop_date: todayISO,
        operator_pick_candidate_id: 'op',
        operator_picked_at: new Date().toISOString(),
        operator_notes: 'telegram: top5_candidate',
        operator_skipped: false,
      },
    });
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const alertCalls: Array<{ title: string; detail: string }> = [];
    const alerter = {
      enabled: true,
      alert: async (_sev: string, title: string, detail: string) => {
        alertCalls.push({ title, detail });
      },
    };
    const invoke = perTitleInvoke({
      'Celebrity wedding of the decade': makeDebateRewrite({
        debate_question: '',
        debate_context: '',
        debate_for_short: '',
        debate_against_short: '',
      }),
      'Senate passes HR-1234 52-48': makeDebateRewrite({}),
    });

    await dropPublishHandler(row(), {
      supabase,
      logger,
      invoke,
      alerter: alerter as unknown as Parameters<typeof dropPublishHandler>[1]['alerter'],
    });

    const notDebatable = alertCalls.find(
      (a) => a.title === "drop_publish operator pick isn't debatable",
    );
    expect(notDebatable).toBeDefined();
    expect(notDebatable!.detail).toMatch(/no_fair_question/);
    expect(notDebatable!.detail).toMatch(/no fair yes\/no question/);
    // Heat #1 publishes.
    expect(state.newsTopicInserts).toHaveLength(1);
    expect(state.newsTopicInserts[0]!.dedup_cluster_id).toBe('HEAT');
    expect(state.pickSourceCalls).toEqual([{ p_drop_date: todayISO, p_pick_source: 'heat' }]);
  });

  it('operator pick with a valid question: operator path publishes with all 4 debate columns', async () => {
    const todayISO = etYMD(new Date());
    const state = baseOperatorState({
      candidates: [
        cand({
          id: 'op',
          dedup_cluster_id: 'OP',
          rank_score: 1.0,
          source_title: 'Senate passes HR-1234 52-48',
        }),
      ],
      heatScoreById: { op: 1.0 },
      shadowRow: {
        drop_date: todayISO,
        operator_pick_candidate_id: 'op',
        operator_picked_at: new Date().toISOString(),
        operator_notes: 'telegram: top5_candidate',
        operator_skipped: false,
      },
    });
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const invoke = perTitleInvoke({
      'Senate passes HR-1234 52-48': makeDebateRewrite({}),
    });

    await dropPublishHandler(row(), { supabase, logger, invoke });

    expect(state.newsTopicInserts).toHaveLength(1);
    const insert = state.newsTopicInserts[0]!;
    expect(insert.dedup_cluster_id).toBe('OP');
    expect(insert.debate_question).toBe(VALID_DEBATE_FIELDS.debate_question);
    expect(insert.debate_context).toBe(VALID_DEBATE_FIELDS.debate_context);
    expect(insert.debate_for_short).toBe(VALID_DEBATE_FIELDS.debate_for_short);
    expect(insert.debate_against_short).toBe(VALID_DEBATE_FIELDS.debate_against_short);
    expect(state.pickSourceCalls).toEqual([{ p_drop_date: todayISO, p_pick_source: 'operator' }]);
  });
});

// ---------------------------------------------------------------------------
// Drop-quality fixture — today's Netanyahu /peek Drop (2026-12-05).
//
// Three defects observed on that Drop and the gates added to catch each:
//   (1) Only one source rendered (npr.org). `clusterOutletsSatisfyS3`
//       + `collectAllowlistedOutletUrls` enforce the S3 outlet-balance
//       invariant at Drop-publish time and collect the other allowlisted
//       outlets for `news_topics.additional_sources`.
//   (2) The FOR side read like a real reason; the AGAINST side was a
//       one-line stub. `sidesBalanced` rejects a pair whose shorter side
//       is under `SIDE_PARITY_MIN_RATIO` (70%) of the longer.
//   (3) The question re-litigated an event already decided ("should the
//       Knesset hold the vote?" when context says the vote already
//       happened). `isStaleQuestion` rejects when the context carries a
//       settled-outcome marker and the question lacks a forward reference.
//
// The fixture is representative of the shape, not a copy of the exact
// Drop — the real NPR article text isn't in-tree.
// ---------------------------------------------------------------------------

const NETANYAHU_FIXTURE = {
  outlets_single_npr: [
    { host: 'npr.org', url: 'https://npr.org/article/knesset-vote', outlet_type: 'news' as const },
  ],
  outlets_two_group: [
    { host: 'npr.org', url: 'https://npr.org/article/knesset-vote', outlet_type: 'news' as const },
    {
      host: 'apnews.com',
      url: 'https://apnews.com/article/knesset-vote',
      outlet_type: 'news' as const,
    },
  ],
  outlets_two_outlets_same_group: [
    // Both NPR (left) and NYT (left) — two outlets, one group. S3 fail.
    { host: 'npr.org', url: 'https://npr.org/article/knesset-vote', outlet_type: 'news' as const },
    {
      host: 'nytimes.com',
      url: 'https://nytimes.com/article/knesset-vote',
      outlet_type: 'news' as const,
    },
  ],
  for_concrete:
    'Likud and PM Netanyahu argue the coalition is needed to finish security operations in Gaza.',
  against_stub: 'Opposition parties disagree.',
  against_balanced:
    'Yesh Atid and MK Lapid argue the coalition has lost its mandate and must call new elections.',
  context_settled:
    'The Knesset held a confidence vote Thursday. PM Netanyahu was confirmed by a 61-59 margin.',
  question_stale: 'Should the Knesset confirm PM Netanyahu in the confidence vote?',
  question_forward: 'Should the Knesset now move to pass the 2027 budget the coalition promised?',
};

function makeNetanyahuRewrite(overrides: Partial<DebateFields>) {
  return {
    headline: '',
    summary: '',
    claim: '',
    debate_question: NETANYAHU_FIXTURE.question_forward,
    debate_context: NETANYAHU_FIXTURE.context_settled,
    debate_for_short: NETANYAHU_FIXTURE.for_concrete,
    debate_against_short: NETANYAHU_FIXTURE.against_balanced,
    ...overrides,
  };
}

describe('Netanyahu Drop fixture — three drop-quality gates', () => {
  describe('(1) S3 outlet-balance invariant at Drop-publish time', () => {
    it("single-outlet cluster (only NPR, matching today's /peek Drop): invariant fails", () => {
      expect(clusterOutletsSatisfyS3(NETANYAHU_FIXTURE.outlets_single_npr)).toBe(false);
    });

    it('two outlets from one lean-group (NPR + NYT, both left): invariant fails', () => {
      expect(clusterOutletsSatisfyS3(NETANYAHU_FIXTURE.outlets_two_outlets_same_group)).toBe(false);
    });

    it('two outlets from two lean-groups (NPR left + AP center): invariant passes', () => {
      expect(clusterOutletsSatisfyS3(NETANYAHU_FIXTURE.outlets_two_group)).toBe(true);
    });

    it('collectAllowlistedOutletUrls excludes the primary and keeps the rest', () => {
      const primary = 'https://npr.org/article/knesset-vote';
      const extras = collectAllowlistedOutletUrls(NETANYAHU_FIXTURE.outlets_two_group, primary);
      expect(extras).toEqual(['https://apnews.com/article/knesset-vote']);
    });

    it('collectAllowlistedOutletUrls skips non-allowlisted outlets even when they appear in the cluster', () => {
      const primary = 'https://apnews.com/article/knesset-vote';
      const extras = collectAllowlistedOutletUrls(
        [
          ...NETANYAHU_FIXTURE.outlets_two_group,
          {
            host: 'random-blog.example',
            url: 'https://random-blog.example/x',
            outlet_type: 'news' as const,
          },
        ],
        primary,
      );
      expect(extras).toEqual(['https://npr.org/article/knesset-vote']);
    });
  });

  describe('(2) Side-parity gate', () => {
    it("concrete FOR vs. one-line AGAINST stub (today's Drop shape): parity fails", () => {
      expect(
        sidesBalanced(
          makeNetanyahuRewrite({ debate_against_short: NETANYAHU_FIXTURE.against_stub }),
        ),
      ).toBe(false);
    });

    it('concrete FOR vs. concrete AGAINST within ~30% length: parity passes', () => {
      expect(sidesBalanced(makeNetanyahuRewrite({}))).toBe(true);
    });

    it('parity threshold is 70% (the ~30% spec)', () => {
      expect(SIDE_PARITY_MIN_RATIO).toBe(0.7);
    });

    it('empty AGAINST side fails parity even when FOR is concrete', () => {
      expect(sidesBalanced(makeNetanyahuRewrite({ debate_against_short: '' }))).toBe(false);
    });
  });

  describe('(3) Staleness gate', () => {
    it('context describes a settled outcome AND question re-asks it: stale', () => {
      expect(
        isStaleQuestion(
          makeNetanyahuRewrite({ debate_question: NETANYAHU_FIXTURE.question_stale }),
        ),
      ).toBe(true);
    });

    it('context describes a settled outcome BUT question asks about what comes next: fresh', () => {
      expect(isStaleQuestion(makeNetanyahuRewrite({}))).toBe(false);
    });

    it('context does NOT describe a settled outcome: question is fresh regardless of wording', () => {
      expect(
        isStaleQuestion(
          makeNetanyahuRewrite({
            debate_question: 'Should the Knesset pass the budget?',
            debate_context:
              'The Knesset is scheduled to vote on the 2027 budget next week; the coalition holds 61 of 120 seats.',
          }),
        ),
      ).toBe(false);
    });

    it('empty question: never stale (nothing to check against)', () => {
      expect(isStaleQuestion(makeNetanyahuRewrite({ debate_question: '' }))).toBe(false);
    });
  });
});
