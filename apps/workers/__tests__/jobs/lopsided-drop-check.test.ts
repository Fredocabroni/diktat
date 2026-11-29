import { beforeAll, describe, expect, it } from 'vitest';

import { lopsidedDropCheckHandler } from '../../src/jobs/lopsided-drop-check.js';
import type { ScheduledJobRow } from '../../src/jobs/scheduler.js';
import type { Logger } from '../../src/logger.js';
import type { ServiceClient } from '../../src/supabase.js';

beforeAll(() => {
  // Minimal env required by loadEnv() inside the handler.
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? 'https://example.com';
  process.env.SUPABASE_URL = process.env.SUPABASE_URL ?? 'https://example.com';
  process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? 'test';
  process.env.UPSTASH_REDIS_REST_URL = process.env.UPSTASH_REDIS_REST_URL ?? 'https://example.com';
  process.env.UPSTASH_REDIS_REST_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN ?? 'test';
});

type FetchArgs = [input: unknown, init?: Record<string, unknown>];
interface FetchCall {
  args: FetchArgs;
  body: Record<string, unknown>;
}

function row(partial: Partial<ScheduledJobRow> = {}): ScheduledJobRow {
  return {
    id: partial.id ?? 'ldc-1',
    job_type: partial.job_type ?? 'lopsided_drop_check',
    idempotency_key: partial.idempotency_key ?? '2026-11-28:00',
    target_user_id: 'target_user_id' in partial ? (partial.target_user_id ?? null) : null,
    payload: partial.payload ?? {
      topic_id: '11111111-2222-4333-8444-555555555555',
    },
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

interface TopicRow {
  id: string;
  headline: string;
  drop_at: string | null;
  published_at: string | null;
  is_drop: boolean;
  lopsided_alert_sent_at: string | null;
}

interface FakeState {
  readonly topic: TopicRow;
  readonly split: {
    agree_count: number;
    disagree_count: number;
    total: number;
    early: boolean;
  } | null;
  rpcCalls: { fn: string; args: Record<string, unknown> }[];
  stampedIds: { id: string; patch: Record<string, unknown> }[];
}

function buildSupabase(state: FakeState): ServiceClient {
  return {
    rpc: (fn: string, args: Record<string, unknown>) => {
      state.rpcCalls.push({ fn, args });
      return Promise.resolve({ data: [state.split], error: null });
    },
    from: (_table: string) => ({
      select: (_cols: string) => ({
        eq: (_col: string, _val: unknown) => ({
          maybeSingle: () => Promise.resolve({ data: state.topic, error: null }),
        }),
      }),
      update: (patch: Record<string, unknown>) => ({
        eq: (_col: string, id: unknown) => ({
          is: (_colIsNull: string, _nullVal: unknown) => {
            state.stampedIds.push({ id: String(id), patch });
            return Promise.resolve({ error: null });
          },
        }),
      }),
    }),
  } as unknown as ServiceClient;
}

function buildLogger(): Logger & {
  calls: { level: string; obj: Record<string, unknown> }[];
} {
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

function buildFetch(): {
  calls: FetchCall[];
  fn: typeof globalThis.fetch;
} {
  const calls: FetchCall[] = [];
  const fn = ((input: unknown, init?: Record<string, unknown>) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ args: [input, init], body });
    return Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve('{"ok":true}'),
    });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fn };
}

describe('lopsidedDropCheckHandler', () => {
  it('escapes <, >, & in the headline when posting to Telegram HTML parse_mode', async () => {
    process.env.TELEGRAM_DIGEST_ENABLED = 'true';
    process.env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
    process.env.TELEGRAM_CHAT_ID = '-1001234';
    process.env.TELEGRAM_OPERATOR_USER_ID = '42';
    const state: FakeState = {
      topic: {
        id: '11111111-2222-4333-8444-555555555555',
        headline: 'A < B & "C" > D',
        drop_at: '2026-11-27T13:00:00.000Z',
        published_at: '2026-11-27T13:00:00.000Z',
        is_drop: true,
        lopsided_alert_sent_at: null,
      },
      split: { agree_count: 85, disagree_count: 5, total: 90, early: false },
      rpcCalls: [],
      stampedIds: [],
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const fetchSpy = buildFetch();

    await lopsidedDropCheckHandler(row(), {
      supabase,
      logger,
      fetch: fetchSpy.fn,
    });

    // One Telegram POST happened.
    expect(fetchSpy.calls).toHaveLength(1);
    const call = fetchSpy.calls[0]!;
    expect(String(call.args[0])).toContain('/sendMessage');
    expect(call.body.parse_mode).toBe('HTML');

    const text = String(call.body.text);
    // The three characters Telegram HTML parse_mode is strict about
    // (<, >, &) are escaped where the headline sits.
    expect(text).toContain('A &lt; B &amp; "C" &gt; D');
    expect(text).not.toMatch(/A < B & "C" > D/);
    // Deliberate HTML the handler controls still renders.
    expect(text).toContain('<b>Not much of a debate');
    expect(text).toContain('<b>AGREE</b> 85 / 90 (94%)');

    // Stamp happened after the send.
    expect(state.stampedIds).toHaveLength(1);
    expect(state.stampedIds[0]?.id).toBe('11111111-2222-4333-8444-555555555555');
  });

  it('rejects a non-UUID payload.topic_id before touching the database', async () => {
    const state: FakeState = {
      topic: {
        id: 'x',
        headline: 'x',
        drop_at: null,
        published_at: null,
        is_drop: false,
        lopsided_alert_sent_at: null,
      },
      split: null,
      rpcCalls: [],
      stampedIds: [],
    };
    const supabase = buildSupabase(state);
    const logger = buildLogger();
    const fetchSpy = buildFetch();

    await expect(
      lopsidedDropCheckHandler(row({ payload: { topic_id: 'not-a-uuid' } }), {
        supabase,
        logger,
        fetch: fetchSpy.fn,
      }),
    ).rejects.toThrow(/invalid payload\.topic_id/);

    // No DB call, no fetch call.
    expect(state.rpcCalls).toHaveLength(0);
    expect(state.stampedIds).toHaveLength(0);
    expect(fetchSpy.calls).toHaveLength(0);
  });
});
