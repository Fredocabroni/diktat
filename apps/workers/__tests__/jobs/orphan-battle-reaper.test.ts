import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  orphanBattleReaperHandler,
  ORPHAN_AGE_MINUTES,
} from '../../src/jobs/orphan-battle-reaper.js';
import type { ScheduledJobRow } from '../../src/jobs/scheduler.js';
import type { Logger } from '../../src/logger.js';
import type { ServiceClient } from '../../src/supabase.js';

// Fixed clock so every "now" in the handler is deterministic.
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');

function row(): ScheduledJobRow {
  return {
    id: 'reaper-1',
    job_type: 'orphan_battle_reaper',
    idempotency_key: '2026-12-01T12:00',
    target_user_id: null,
    payload: { tick_at: '2026-12-01T12:00:00Z' },
    status: 'processing',
    attempts: 1,
    max_attempts: 5,
    available_at: new Date(NOW_MS).toISOString(),
    locked_at: new Date(NOW_MS).toISOString(),
    locked_by: 'workers-test',
    last_error: null,
    processed_at: null,
    created_at: new Date(NOW_MS - 60 * 60_000).toISOString(),
    updated_at: new Date(NOW_MS).toISOString(),
  };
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

interface SelectBuilder {
  from: string;
  action: 'select' | 'update';
  filters: Array<{ op: string; args: unknown[] }>;
  updateValues?: Record<string, unknown>;
  terminalData: unknown;
  terminalError: { message: string } | null;
}

function supabaseStub(opts: {
  liveBattles: Array<{ id: string; mode: string; started_at: string | null; created_at: string }>;
  updateOutcome?: (battleId: string) => {
    data: { id: string }[] | null;
    error: { message: string } | null;
  };
}): { client: ServiceClient; calls: SelectBuilder[] } {
  const calls: SelectBuilder[] = [];
  const client = {
    from(table: string) {
      const builder: Partial<SelectBuilder> & { select?: unknown; update?: unknown } = {
        from: table,
        filters: [],
      };
      const select = (_cols: string) => {
        builder.action = 'select';
        return chain;
      };
      const update = (values: Record<string, unknown>) => {
        builder.action = 'update';
        builder.updateValues = values;
        return chain;
      };
      const chain = {
        eq(col: string, val: unknown) {
          builder.filters!.push({ op: 'eq', args: [col, val] });
          return chain;
        },
        or(expr: string) {
          builder.filters!.push({ op: 'or', args: [expr] });
          return chain;
        },
        limit(n: number) {
          builder.filters!.push({ op: 'limit', args: [n] });
          // Terminal on select
          const final = builder as SelectBuilder;
          final.terminalData = opts.liveBattles;
          final.terminalError = null;
          calls.push(final);
          return Promise.resolve({ data: final.terminalData, error: final.terminalError });
        },
        select(_cols: string) {
          // Terminal on update: UPDATE ... SELECT id
          const final = builder as SelectBuilder;
          const eqId = final.filters!.find((f) => f.op === 'eq' && (f.args[0] as string) === 'id');
          const battleId = eqId ? (eqId.args[1] as string) : '';
          const outcome = opts.updateOutcome
            ? opts.updateOutcome(battleId)
            : { data: [{ id: battleId }], error: null };
          final.terminalData = outcome.data;
          final.terminalError = outcome.error;
          calls.push(final);
          return Promise.resolve({ data: outcome.data, error: outcome.error });
        },
      };
      return { select, update };
    },
  } as unknown as ServiceClient;
  return { client, calls };
}

describe('orphanBattleReaperHandler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('no-ops when no orphans are live', async () => {
    const { client, calls } = supabaseStub({ liveBattles: [] });
    const logger = buildLogger();
    await orphanBattleReaperHandler(row(), { supabase: client, logger });

    const noneFound = logger.calls.find((c) => c.obj.event === 'orphan_battle_reaper.none_found');
    expect(noneFound).toBeDefined();
    expect(calls.length).toBe(1);
    expect(calls[0]!.action).toBe('select');
  });

  it('builds the SELECT with status=live, the cutoff, and the row cap', async () => {
    const { client, calls } = supabaseStub({ liveBattles: [] });
    const logger = buildLogger();
    await orphanBattleReaperHandler(row(), { supabase: client, logger });

    const sel = calls[0]!;
    expect(sel.from).toBe('battles');
    expect(sel.action).toBe('select');
    const status = sel.filters.find((f) => f.op === 'eq' && f.args[0] === 'status');
    expect(status?.args[1]).toBe('live');
    const or = sel.filters.find((f) => f.op === 'or');
    expect(or).toBeDefined();
    const orExpr = String(or!.args[0]);
    // Cutoff = NOW - ORPHAN_AGE_MINUTES.
    const cutoff = new Date(NOW_MS - ORPHAN_AGE_MINUTES * 60_000).toISOString();
    expect(orExpr).toContain(`started_at.lt.${cutoff}`);
    expect(orExpr).toContain(`created_at.lt.${cutoff}`);
    const limit = sel.filters.find((f) => f.op === 'limit');
    expect(limit?.args[0]).toBe(100);
  });

  it('cancels one orphan: UPDATE sets status=cancelled with status=live claim guard', async () => {
    const started = new Date(NOW_MS - 45 * 60_000).toISOString();
    const { client, calls } = supabaseStub({
      liveBattles: [{ id: 'battle-A', mode: 'trivia', started_at: started, created_at: started }],
    });
    const logger = buildLogger();
    await orphanBattleReaperHandler(row(), { supabase: client, logger });

    const upd = calls.find((c) => c.action === 'update')!;
    expect(upd).toBeDefined();
    expect(upd.updateValues?.status).toBe('cancelled');
    expect(typeof upd.updateValues?.ended_at).toBe('string');
    const byId = upd.filters.find((f) => f.op === 'eq' && f.args[0] === 'id');
    expect(byId?.args[1]).toBe('battle-A');
    const liveGuard = upd.filters.find((f) => f.op === 'eq' && f.args[0] === 'status');
    expect(liveGuard?.args[1]).toBe('live');

    const done = logger.calls.find((c) => c.obj.event === 'orphan_battle_reaper.done');
    expect(done?.obj.cancelled).toBe(1);
    expect(done?.obj.skipped).toBe(0);
  });

  it('counts a claim-lost UPDATE (0 rows) as skipped, not cancelled', async () => {
    const started = new Date(NOW_MS - 45 * 60_000).toISOString();
    const { client } = supabaseStub({
      liveBattles: [{ id: 'battle-B', mode: 'trivia', started_at: started, created_at: started }],
      updateOutcome: () => ({ data: [], error: null }),
    });
    const logger = buildLogger();
    await orphanBattleReaperHandler(row(), { supabase: client, logger });

    const done = logger.calls.find((c) => c.obj.event === 'orphan_battle_reaper.done');
    expect(done?.obj.cancelled).toBe(0);
    expect(done?.obj.skipped).toBe(1);
  });

  it('a single UPDATE error does not abort the sweep; keeps going on the rest', async () => {
    const started = new Date(NOW_MS - 45 * 60_000).toISOString();
    const { client } = supabaseStub({
      liveBattles: [
        { id: 'battle-C', mode: 'trivia', started_at: started, created_at: started },
        { id: 'battle-D', mode: 'open_debate', started_at: started, created_at: started },
      ],
      updateOutcome: (battleId) =>
        battleId === 'battle-C'
          ? { data: null, error: { message: 'transient' } }
          : { data: [{ id: battleId }], error: null },
    });
    const logger = buildLogger();
    await orphanBattleReaperHandler(row(), { supabase: client, logger });

    const errorLog = logger.calls.find((c) => c.obj.event === 'orphan_battle_reaper.update_failed');
    expect(errorLog?.obj.battleId).toBe('battle-C');

    const done = logger.calls.find((c) => c.obj.event === 'orphan_battle_reaper.done');
    expect(done?.obj.cancelled).toBe(1);
    expect(done?.obj.skipped).toBe(1);
  });

  it('a SELECT error throws so the scheduler retries', async () => {
    const client = {
      from() {
        return {
          select: () => ({
            eq: () => ({
              or: () => ({
                limit: () => Promise.resolve({ data: null, error: { message: 'db down' } }),
              }),
            }),
          }),
        };
      },
    } as unknown as ServiceClient;
    const logger = buildLogger();
    await expect(orphanBattleReaperHandler(row(), { supabase: client, logger })).rejects.toThrow(
      /orphan_battle_reaper\.select/,
    );
  });
});
