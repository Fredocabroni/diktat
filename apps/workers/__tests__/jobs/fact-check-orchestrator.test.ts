import { describe, expect, it } from 'vitest';

import { factCheckOrchestratorHandler } from '../../src/jobs/fact-check-orchestrator.js';
import type { ScheduledJobRow } from '../../src/jobs/scheduler.js';
import type { Logger } from '../../src/logger.js';
import type { ServiceClient } from '../../src/supabase.js';

const CLAIM_ID = 'cd66f3e0-aaaa-4aaa-aaaa-aaaaaaaaaaaa';

function row(partial: Partial<ScheduledJobRow> = {}): ScheduledJobRow {
  return {
    id: partial.id ?? 'fc-1',
    job_type: partial.job_type ?? 'fact_check',
    idempotency_key: partial.idempotency_key ?? CLAIM_ID,
    target_user_id: null,
    payload: partial.payload ?? { claim_id: CLAIM_ID },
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

interface RpcCall {
  fn: string;
  args: Record<string, unknown>;
}
interface UpdateCall {
  table: string;
  patch: Record<string, unknown>;
  whereId: string;
}
interface FakeState {
  rpcCalls: RpcCall[];
  rpcResults: Map<string, { data: unknown; error: { message: string } | null }>;
  selects: Array<{ table: string; whereId: string; result: unknown }>;
  updates: UpdateCall[];
  updateError: { message: string } | null;
}

function buildSupabase(state: FakeState, claimRow: unknown = null): ServiceClient {
  return {
    rpc: (fn: string, args: Record<string, unknown>) => {
      state.rpcCalls.push({ fn, args });
      const r = state.rpcResults.get(fn) ?? { data: null, error: null };
      return Promise.resolve(r);
    },
    from: (table: string) => ({
      select: (_cols: string) => ({
        eq: (_col: string, val: unknown) => ({
          maybeSingle: () => {
            state.selects.push({ table, whereId: String(val), result: claimRow });
            return Promise.resolve({ data: claimRow, error: null });
          },
        }),
      }),
      update: (patch: Record<string, unknown>) => ({
        eq: (_col: string, id: unknown) => {
          state.updates.push({ table, patch, whereId: String(id) });
          return Promise.resolve({ error: state.updateError });
        },
      }),
    }),
  } as unknown as ServiceClient;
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

function fakeInvoke(opts: {
  verdict: string;
  confidence?: number;
  reason?: string;
  contestedReason?: string | null;
  sources?: Array<{ url: string; label: string; snippet: string | null }>;
  provider?: 'anthropic' | 'perplexity';
  model?: string;
  usd?: number;
}): unknown {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return async (_req: any) =>
    ({
      output: {
        verdict: opts.verdict,
        confidence: opts.confidence ?? 0.8,
        reason: opts.reason ?? 'fixture',
        contested_reason: opts.contestedReason ?? null,
        sources: opts.sources ?? [
          {
            url: 'https://www.congress.gov/bill/118th-congress/house-bill/7521',
            label: 'PAFACA',
            snippet: null,
          },
        ],
      },
      provider: opts.provider ?? 'anthropic',
      model: opts.model ?? 'claude-sonnet-4-6',
      usd: opts.usd ?? 0.003,
      latencyMs: 1200,
      task: 'sourced_factcheck',
    }) as never;
}

const FAKE_FETCH = (() =>
  Promise.resolve({
    status: 200,
  } as Response)) as unknown as typeof globalThis.fetch;

const PROVIDER_ENV = { xaiAvailable: false, perplexityAvailable: false };

describe('factCheckOrchestratorHandler', () => {
  it('throws when invoke/providerEnv/fetch are missing in deps (boot-wiring regression guard)', async () => {
    const state: FakeState = {
      rpcCalls: [],
      rpcResults: new Map(),
      selects: [],
      updates: [],
      updateError: null,
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    await expect(factCheckOrchestratorHandler(row(), { supabase, logger })).rejects.toThrow(
      /requires invoke \+ providerEnv \+ fetch/,
    );
  });

  it('throws when payload.claim_id is missing', async () => {
    const state: FakeState = {
      rpcCalls: [],
      rpcResults: new Map(),
      selects: [],
      updates: [],
      updateError: null,
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    await expect(
      factCheckOrchestratorHandler(row({ payload: {} }), {
        supabase,
        logger,
        invoke: fakeInvoke({ verdict: 'supported' }) as never,
        providerEnv: PROVIDER_ENV,
        fetch: FAKE_FETCH,
      }),
    ).rejects.toThrow(/payload.claim_id is required/);
  });

  it('cache_hit: dedup returns hit, handler short-circuits without invoking fabric', async () => {
    const state: FakeState = {
      rpcCalls: [],
      rpcResults: new Map([
        ['fact_check_dedup_lookup', { data: { hit: true, verdict: { id: 'v1' } }, error: null }],
      ]),
      selects: [],
      updates: [],
      updateError: null,
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    let invokeCount = 0;
    const trackingInvoke = (async () => {
      invokeCount += 1;
      return { output: {} } as never;
    }) as unknown as never;
    await factCheckOrchestratorHandler(row(), {
      supabase,
      logger,
      invoke: trackingInvoke,
      providerEnv: PROVIDER_ENV,
      fetch: FAKE_FETCH,
    });
    expect(invokeCount).toBe(0);
    expect(state.rpcCalls).toEqual([
      {
        fn: 'fact_check_dedup_lookup',
        // p_force_miss defaults to false; the orchestrator forwards it
        // from scheduled_jobs payload (unset here → false).
        args: { p_claim_id: CLAIM_ID, p_force_miss: false },
      },
    ]);
    expect(state.updates).toHaveLength(1);
    const patch = state.updates[0]?.patch as { payload: Record<string, unknown> };
    expect(patch.payload.outcome).toBe('cache_hit');
    expect(logger.calls.find((c) => c.obj.event === 'fact_check.cache_hit')).toBeDefined();
  });

  it('claim_missing: claim row deleted between enqueue and dispatch — marks done, no fabric call', async () => {
    const state: FakeState = {
      rpcCalls: [],
      rpcResults: new Map([['fact_check_dedup_lookup', { data: { hit: false }, error: null }]]),
      selects: [],
      updates: [],
      updateError: null,
    };
    const supabase = buildSupabase(state, null); // claim row not found
    const logger = buildLogger();
    let invokeCount = 0;
    const trackingInvoke = (async () => {
      invokeCount += 1;
      return { output: {} } as never;
    }) as unknown as never;
    await factCheckOrchestratorHandler(row(), {
      supabase,
      logger,
      invoke: trackingInvoke,
      providerEnv: PROVIDER_ENV,
      fetch: FAKE_FETCH,
    });
    expect(invokeCount).toBe(0);
    const patch = state.updates[0]?.patch as { payload: Record<string, unknown> };
    expect(patch.payload.outcome).toBe('claim_missing');
    expect(logger.calls.find((c) => c.obj.event === 'fact_check.claim_missing')).toBeDefined();
  });

  it.each(['supported', 'refuted', 'mixed', 'unverifiable'] as const)(
    'happy path: invokes fabric, persists verdict and sources (%s)',
    async (verdictValue) => {
      const verdictId = 'v-fixture';
      const state: FakeState = {
        rpcCalls: [],
        rpcResults: new Map([
          ['fact_check_dedup_lookup', { data: { hit: false }, error: null }],
          ['fact_check_persist_verdict', { data: verdictId, error: null }],
        ]),
        selects: [],
        updates: [],
        updateError: null,
      };
      const supabase = buildSupabase(state, {
        id: CLAIM_ID,
        claim_text: 'A claim about a thing.',
        claim_context: 'ctx',
      });
      const logger = buildLogger();
      await factCheckOrchestratorHandler(row(), {
        supabase,
        logger,
        invoke: fakeInvoke({ verdict: verdictValue }) as never,
        providerEnv: PROVIDER_ENV,
        fetch: FAKE_FETCH,
      });
      const persistCall = state.rpcCalls.find((c) => c.fn === 'fact_check_persist_verdict');
      expect(persistCall).toBeDefined();
      const persistArgs = persistCall!.args as {
        p_claim_id: string;
        p_verdict: { verdict: string; route: string; retrieval_mode: string; model: string };
        p_sources: Array<{ url: string; fetch_status: string; position: number }>;
      };
      expect(persistArgs.p_claim_id).toBe(CLAIM_ID);
      expect(persistArgs.p_verdict.verdict).toBe(verdictValue);
      expect(persistArgs.p_verdict.route).toBe('sourced_factcheck');
      expect(persistArgs.p_verdict.retrieval_mode).toBe('none');
      expect(persistArgs.p_sources).toHaveLength(1);
      expect(persistArgs.p_sources[0]?.fetch_status).toBe('skipped'); // congress.gov is whitelisted
      const stamp = state.updates.find((u) => u.table === 'scheduled_jobs');
      const patch = stamp!.patch as { payload: Record<string, unknown> };
      expect(patch.payload.outcome).toBe('verdict_recorded');
      expect(patch.payload.verdict_id).toBe(verdictId);
      expect(patch.payload.retrieval_mode).toBe('none');
    },
  );

  it('contested: requires contested_reason; Zod refine accepts when present', async () => {
    const verdictId = 'v-contested';
    const state: FakeState = {
      rpcCalls: [],
      rpcResults: new Map([
        ['fact_check_dedup_lookup', { data: { hit: false }, error: null }],
        ['fact_check_persist_verdict', { data: verdictId, error: null }],
      ]),
      selects: [],
      updates: [],
      updateError: null,
    };
    const supabase = buildSupabase(state, {
      id: CLAIM_ID,
      claim_text: 'Policy X is better than policy Y.',
      claim_context: '',
    });
    const logger = buildLogger();
    await factCheckOrchestratorHandler(row(), {
      supabase,
      logger,
      invoke: fakeInvoke({
        verdict: 'contested',
        contestedReason: 'Value-laden — disagreement on goal weights.',
      }) as never,
      providerEnv: PROVIDER_ENV,
      fetch: FAKE_FETCH,
    });
    const persistArgs = state.rpcCalls.find((c) => c.fn === 'fact_check_persist_verdict')!.args as {
      p_verdict: { verdict: string; contested_reason: string };
    };
    expect(persistArgs.p_verdict.verdict).toBe('contested');
    expect(persistArgs.p_verdict.contested_reason).toMatch(/Value-laden/);
  });

  it('retrieval_mode stamps "perplexity" when fabric routes to perplexity', async () => {
    const state: FakeState = {
      rpcCalls: [],
      rpcResults: new Map([
        ['fact_check_dedup_lookup', { data: { hit: false }, error: null }],
        ['fact_check_persist_verdict', { data: 'v', error: null }],
      ]),
      selects: [],
      updates: [],
      updateError: null,
    };
    const supabase = buildSupabase(state, {
      id: CLAIM_ID,
      claim_text: 'A claim about a thing.',
      claim_context: '',
    });
    const logger = buildLogger();
    await factCheckOrchestratorHandler(row(), {
      supabase,
      logger,
      invoke: fakeInvoke({
        verdict: 'supported',
        provider: 'perplexity',
        model: 'sonar-large-online',
      }) as never,
      providerEnv: { xaiAvailable: false, perplexityAvailable: true },
      fetch: FAKE_FETCH,
    });
    const persistArgs = state.rpcCalls.find((c) => c.fn === 'fact_check_persist_verdict')!.args as {
      p_verdict: { retrieval_mode: string; model: string };
    };
    expect(persistArgs.p_verdict.retrieval_mode).toBe('perplexity');
    expect(persistArgs.p_verdict.model).toBe('sonar-large-online');
  });

  // --------------------------------------------------------------------
  // P4 batch — Perplexity grounding
  // --------------------------------------------------------------------

  it('today\'s behaviour exactly: no PERPLEXITY_API_KEY → fabric fallback to Sonnet, retrieval_mode="none", authoritative=false', async () => {
    // Simulates the state on main: perplexityAvailable=false in
    // providerEnv so routing hands sourced_factcheck to Sonnet 4.6.
    // Orchestrator stamps retrieval_mode='none' (from the provider on
    // the invokeResult), and authoritative=false falls out even if
    // the model listed .gov URLs — the Sonnet-from-memory path cannot
    // ground.
    const state: FakeState = {
      rpcCalls: [],
      rpcResults: new Map([
        ['fact_check_dedup_lookup', { data: { hit: false }, error: null }],
        ['fact_check_persist_verdict', { data: 'v', error: null }],
      ]),
      selects: [],
      updates: [],
      updateError: null,
    };
    const supabase = buildSupabase(state, {
      id: CLAIM_ID,
      claim_text: 'A claim about a thing.',
      claim_context: '',
    });
    const logger = buildLogger();
    await factCheckOrchestratorHandler(row(), {
      supabase,
      logger,
      invoke: fakeInvoke({
        verdict: 'supported',
        provider: 'anthropic', // fabric fell back to Sonnet
        model: 'claude-sonnet-4-6',
        sources: [{ url: 'https://supremecourt.gov/opinions/x.pdf', label: 's', snippet: null }],
      }) as never,
      providerEnv: { xaiAvailable: false, perplexityAvailable: false },
      fetch: FAKE_FETCH,
    });
    const persistArgs = state.rpcCalls.find((c) => c.fn === 'fact_check_persist_verdict')!.args as {
      p_verdict: { retrieval_mode: string; authoritative: boolean };
    };
    expect(persistArgs.p_verdict.retrieval_mode).toBe('none');
    expect(persistArgs.p_verdict.authoritative).toBe(false);
  });

  it('authoritative=true when provider=perplexity AND at least one source is .gov', async () => {
    const state: FakeState = {
      rpcCalls: [],
      rpcResults: new Map([
        ['fact_check_dedup_lookup', { data: { hit: false }, error: null }],
        ['fact_check_persist_verdict', { data: 'v', error: null }],
      ]),
      selects: [],
      updates: [],
      updateError: null,
    };
    const supabase = buildSupabase(state, {
      id: CLAIM_ID,
      claim_text: 'claim',
      claim_context: '',
    });
    const logger = buildLogger();
    await factCheckOrchestratorHandler(row(), {
      supabase,
      logger,
      invoke: fakeInvoke({
        verdict: 'supported',
        provider: 'perplexity',
        model: 'sonar',
        sources: [
          { url: 'https://bls.gov/x.htm', label: 'bls', snippet: null },
          { url: 'https://random-blog.example/post', label: 'blog', snippet: null },
        ],
      }) as never,
      providerEnv: { xaiAvailable: false, perplexityAvailable: true },
      fetch: FAKE_FETCH,
    });
    const persistArgs = state.rpcCalls.find((c) => c.fn === 'fact_check_persist_verdict')!.args as {
      p_verdict: { retrieval_mode: string; authoritative: boolean };
      p_sources: Array<{ url: string; source_quality: string }>;
    };
    expect(persistArgs.p_verdict.retrieval_mode).toBe('perplexity');
    expect(persistArgs.p_verdict.authoritative).toBe(true);
    // Each source carries the server-derived source_quality (never
    // trusted from the model).
    expect(persistArgs.p_sources[0]?.source_quality).toBe('primary');
    expect(persistArgs.p_sources[1]?.source_quality).toBe('other');
  });

  it('authoritative=false when provider=perplexity but EVERY source is other (operator contract)', async () => {
    const state: FakeState = {
      rpcCalls: [],
      rpcResults: new Map([
        ['fact_check_dedup_lookup', { data: { hit: false }, error: null }],
        ['fact_check_persist_verdict', { data: 'v', error: null }],
      ]),
      selects: [],
      updates: [],
      updateError: null,
    };
    const supabase = buildSupabase(state, {
      id: CLAIM_ID,
      claim_text: 'claim',
      claim_context: '',
    });
    const logger = buildLogger();
    await factCheckOrchestratorHandler(row(), {
      supabase,
      logger,
      invoke: fakeInvoke({
        verdict: 'supported',
        provider: 'perplexity',
        model: 'sonar',
        sources: [
          { url: 'https://random-blog.example/a', label: 'a', snippet: null },
          { url: 'https://commercial-case-law.example/b', label: 'b', snippet: null },
        ],
      }) as never,
      providerEnv: { xaiAvailable: false, perplexityAvailable: true },
      fetch: FAKE_FETCH,
    });
    const persistArgs = state.rpcCalls.find((c) => c.fn === 'fact_check_persist_verdict')!.args as {
      p_verdict: { retrieval_mode: string; authoritative: boolean };
    };
    expect(persistArgs.p_verdict.retrieval_mode).toBe('perplexity');
    expect(persistArgs.p_verdict.authoritative).toBe(false);
  });

  it('force_miss=true in payload forwards to fact_check_dedup_lookup (recheck sweep path)', async () => {
    const state: FakeState = {
      rpcCalls: [],
      rpcResults: new Map([
        ['fact_check_dedup_lookup', { data: { hit: false }, error: null }],
        ['fact_check_persist_verdict', { data: 'v', error: null }],
      ]),
      selects: [],
      updates: [],
      updateError: null,
    };
    const supabase = buildSupabase(state, {
      id: CLAIM_ID,
      claim_text: 'claim',
      claim_context: '',
    });
    const logger = buildLogger();
    await factCheckOrchestratorHandler(
      row({
        payload: { claim_id: CLAIM_ID, force_miss: true },
      }),
      {
        supabase,
        logger,
        invoke: fakeInvoke({ verdict: 'supported', provider: 'perplexity' }) as never,
        providerEnv: { xaiAvailable: false, perplexityAvailable: true },
        fetch: FAKE_FETCH,
      },
    );
    const dedupCall = state.rpcCalls.find((c) => c.fn === 'fact_check_dedup_lookup');
    expect(dedupCall?.args).toEqual({ p_claim_id: CLAIM_ID, p_force_miss: true });
  });

  it('dedup RPC error → throws so the scheduler retries with backoff', async () => {
    const state: FakeState = {
      rpcCalls: [],
      rpcResults: new Map([
        ['fact_check_dedup_lookup', { data: null, error: { message: 'sql: timeout' } }],
      ]),
      selects: [],
      updates: [],
      updateError: null,
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    await expect(
      factCheckOrchestratorHandler(row(), {
        supabase,
        logger,
        invoke: fakeInvoke({ verdict: 'supported' }) as never,
        providerEnv: PROVIDER_ENV,
        fetch: FAKE_FETCH,
      }),
    ).rejects.toThrow(/fact_check_dedup_lookup RPC failed.*timeout/);
  });

  it('persist RPC error → throws (re-attempt will cache-hit; verdict is durable)', async () => {
    const state: FakeState = {
      rpcCalls: [],
      rpcResults: new Map([
        ['fact_check_dedup_lookup', { data: { hit: false }, error: null }],
        ['fact_check_persist_verdict', { data: null, error: { message: 'permission denied' } }],
      ]),
      selects: [],
      updates: [],
      updateError: null,
    };
    const supabase = buildSupabase(state, {
      id: CLAIM_ID,
      claim_text: 'A claim about a thing.',
      claim_context: '',
    });
    const logger = buildLogger();
    await expect(
      factCheckOrchestratorHandler(row(), {
        supabase,
        logger,
        invoke: fakeInvoke({ verdict: 'supported' }) as never,
        providerEnv: PROVIDER_ENV,
        fetch: FAKE_FETCH,
      }),
    ).rejects.toThrow(/fact_check_persist_verdict RPC failed.*permission denied/);
  });

  // Follow-up to #353: an og:title alone is not grounding. The
  // fetched-source path must stamp retrieval_mode='fetched' only when
  // real body/description text landed; title-only falls through to
  // the provider-derived mode.
  describe('retrieval_mode fetched-vs-none (title-only guard)', () => {
    const REF_ID = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
    const SOURCE_URL = 'https://www.reuters.com/world/story-x';

    const fetchServing = (html: string): typeof globalThis.fetch =>
      (async (_input: unknown, _init?: unknown): Promise<Response> =>
        ({
          status: 200,
          ok: true,
          headers: { get: () => null },
          body: null,
          arrayBuffer: async () => new TextEncoder().encode(html).buffer,
        }) as unknown as Response) as unknown as typeof globalThis.fetch;

    function runOrchestrator(html: string) {
      const state: FakeState = {
        rpcCalls: [],
        rpcResults: new Map([
          ['fact_check_dedup_lookup', { data: { hit: false }, error: null }],
          ['fact_check_persist_verdict', { data: 'v', error: null }],
        ]),
        selects: [],
        updates: [],
        updateError: null,
      };
      // Single row carries both the claim fields and news_topics.primary_source_url;
      // buildSupabase returns the same row for both maybeSingle() calls.
      const supabase = buildSupabase(state, {
        id: CLAIM_ID,
        claim_text: 'claim',
        claim_context: '',
        ref_type: 'news_topic',
        ref_id: REF_ID,
        primary_source_url: SOURCE_URL,
      });
      const logger = buildLogger();
      return { state, supabase, logger } as const;
    }

    it('title-only fetch → retrieval_mode="none", log event stamps titleOnly=true', async () => {
      const titleOnlyHtml =
        '<html><head><meta property="og:title" content="A Breaking Story"></head><body></body></html>';
      const { state, supabase, logger } = runOrchestrator(titleOnlyHtml);
      await factCheckOrchestratorHandler(row(), {
        supabase,
        logger,
        invoke: fakeInvoke({ verdict: 'supported', provider: 'anthropic' }) as never,
        providerEnv: PROVIDER_ENV,
        fetch: fetchServing(titleOnlyHtml),
      });
      const persistArgs = state.rpcCalls.find((c) => c.fn === 'fact_check_persist_verdict')!
        .args as { p_verdict: { retrieval_mode: string; authoritative: boolean } };
      expect(persistArgs.p_verdict.retrieval_mode).toBe('none');
      const fetchedLog = logger.calls.find(
        (c) => (c.obj as { event?: string }).event === 'fact_check.fetched_source',
      );
      expect(fetchedLog?.obj).toMatchObject({ grounded: false, titleOnly: true });
    });

    it('title+description fetch → retrieval_mode="fetched", log event stamps titleOnly=false', async () => {
      const fullHtml =
        '<html><head>' +
        '<meta property="og:title" content="A Breaking Story">' +
        '<meta property="og:description" content="Body paragraph with real context.">' +
        '</head><body></body></html>';
      const { state, supabase, logger } = runOrchestrator(fullHtml);
      await factCheckOrchestratorHandler(row(), {
        supabase,
        logger,
        invoke: fakeInvoke({ verdict: 'supported', provider: 'anthropic' }) as never,
        providerEnv: PROVIDER_ENV,
        fetch: fetchServing(fullHtml),
      });
      const persistArgs = state.rpcCalls.find((c) => c.fn === 'fact_check_persist_verdict')!
        .args as { p_verdict: { retrieval_mode: string } };
      expect(persistArgs.p_verdict.retrieval_mode).toBe('fetched');
      const fetchedLog = logger.calls.find(
        (c) => (c.obj as { event?: string }).event === 'fact_check.fetched_source',
      );
      expect(fetchedLog?.obj).toMatchObject({ grounded: true, titleOnly: false });
    });
  });
});
