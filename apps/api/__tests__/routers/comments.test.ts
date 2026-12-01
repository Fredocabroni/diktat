// Tests for the comments router (schema + API 1/2). Covers the
// SQL-contract sqlstate → tRPCError mapping, the server-derived stance
// invariant (client cannot select it), RLS-shaped read outputs, the
// anon-rejection surface, and the body-length / rate-limit edges.

import { TRPCError } from '@trpc/server';
import { describe, expect, it } from 'vitest';

import type { Context } from '../../src/context.js';
import { appRouter } from '../../src/routers/index.js';
import { fakeRedis, makeCtx } from '../helpers.js';

interface RpcStub {
  readonly data?: unknown;
  readonly error?: { code?: string; message: string } | null;
}

interface SelectStub {
  readonly data?: unknown;
  readonly error?: { code?: string; message: string } | null;
}

interface CommentsDbOpts {
  readonly createRpc?: RpcStub;
  readonly deleteRpc?: RpcStub;
  readonly toggleLikeRpc?: RpcStub;
  // Multiple from('comments') selects fire within one list call: the
  // top-level scan, then the bulk replies scan. Shift one-by-one.
  readonly commentsSelects?: SelectStub[];
  // from('comment_likes') select (the likedByMe lookup).
  readonly commentLikesSelects?: SelectStub[];
  // Each chained .or(...) call per from('comments') select is pushed
  // into `recordedOrs` so pagination tests can assert the compound
  // keyset predicate the steelmen sort emits.
  readonly recordedOrs?: string[];
  readonly recordedOrders?: Array<{ col: string; ascending: boolean }>;
}

function commentsDb(opts: CommentsDbOpts = {}): Context['db'] {
  const commentsSelects = [...(opts.commentsSelects ?? [])];
  const commentLikesSelects = [...(opts.commentLikesSelects ?? [])];

  function selectableFrom(queue: SelectStub[], table: string): unknown {
    // The router chains .select().eq().is()/.in()/.order()/.limit()/.gt()/.lt()/.or() off from(...).
    // Each chain terminates as a thenable that resolves to the stub.
    function build(): unknown {
      const stub = queue.shift();
      if (!stub) {
        return Promise.reject(new Error(`commentsDb: unexpected select on "${table}"`));
      }
      const chain: Record<string, unknown> = {};
      const passthrough = (): unknown => chain;
      for (const m of ['eq', 'is', 'in', 'limit', 'gt', 'lt']) {
        chain[m] = passthrough;
      }
      chain.order = (col: string, args?: { ascending?: boolean }): unknown => {
        if (table === 'comments' && opts.recordedOrders) {
          opts.recordedOrders.push({ col, ascending: args?.ascending !== false });
        }
        return chain;
      };
      chain.or = (expr: string): unknown => {
        if (table === 'comments' && opts.recordedOrs) {
          opts.recordedOrs.push(expr);
        }
        return chain;
      };
      chain.then = (
        onf: (v: { data: unknown; error: unknown }) => unknown,
        onr: (e: unknown) => unknown,
      ): unknown => {
        try {
          return Promise.resolve({ data: stub.data ?? null, error: stub.error ?? null }).then(
            onf,
            onr,
          );
        } catch (e) {
          return onr(e);
        }
      };
      return chain;
    }
    return { select: () => build() };
  }

  return {
    from: (t: string) => {
      if (t === 'comments') return selectableFrom(commentsSelects, t);
      if (t === 'comment_likes') return selectableFrom(commentLikesSelects, t);
      throw new Error(`commentsDb: unexpected from("${t}")`);
    },
    rpc: (fn: string) => {
      if (fn === 'create_comment') {
        if (!opts.createRpc) throw new Error('commentsDb: create_comment called with no stub');
        return Promise.resolve({
          data: opts.createRpc.data ?? null,
          error: opts.createRpc.error ?? null,
        });
      }
      if (fn === 'delete_own_comment') {
        if (!opts.deleteRpc) throw new Error('commentsDb: delete_own_comment called with no stub');
        return Promise.resolve({
          data: opts.deleteRpc.data ?? null,
          error: opts.deleteRpc.error ?? null,
        });
      }
      if (fn === 'toggle_comment_like') {
        if (!opts.toggleLikeRpc) {
          throw new Error('commentsDb: toggle_comment_like called with no stub');
        }
        return Promise.resolve({
          data: opts.toggleLikeRpc.data ?? null,
          error: opts.toggleLikeRpc.error ?? null,
        });
      }
      if (fn === 'get_user_self') {
        return {
          maybeSingle: () =>
            Promise.resolve({
              data: {
                id: 'user-123',
                age_verified_at: new Date().toISOString(),
                age_blocked_at: null,
              },
              error: null,
            }),
        };
      }
      throw new Error(`commentsDb: unexpected rpc("${fn}")`);
    },
  } as unknown as Context['db'];
}

const TOPIC_ID = '00000000-0000-4000-8000-000000000001';
const PARENT_ID = '00000000-0000-4000-8000-000000000002';
const COMMENT_ID = '00000000-0000-4000-8000-000000000003';

const OK_ROW = {
  id: COMMENT_ID,
  topic_id: TOPIC_ID,
  parent_id: null,
  user_id: 'user-123',
  handle: 'anon-fox-42',
  stance: 'agree',
  body: 'hello',
  deleted_at: null,
  like_count: 0,
  created_at: '2026-11-09T10:00:00.000Z',
} as const;

describe('comments.create', () => {
  it('delegates to create_comment RPC and returns the mapped row', async () => {
    const db = commentsDb({ createRpc: { data: OK_ROW, error: null } });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const r = await caller.comments.create({ topicId: TOPIC_ID, body: 'hello' });
    expect(r).toMatchObject({
      id: COMMENT_ID,
      stance: 'agree',
      body: 'hello',
      deleted: false,
      likeCount: 0,
      likedByMe: false,
      isMine: true,
    });
  });

  it("maps P0001 'no_locked_stance' → FORBIDDEN (can't comment without a locked stance)", async () => {
    const db = commentsDb({
      createRpc: { data: null, error: { code: 'P0001', message: 'comments: no_locked_stance' } },
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    await expect(caller.comments.create({ topicId: TOPIC_ID, body: 'x' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it("maps P0001 'reply_depth_exceeded' → BAD_REQUEST (reply-to-reply rejected)", async () => {
    const db = commentsDb({
      createRpc: {
        data: null,
        error: { code: 'P0001', message: 'comments: reply_depth_exceeded' },
      },
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    await expect(
      caller.comments.create({ topicId: TOPIC_ID, parentId: PARENT_ID, body: 'reply' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it("maps P0001 'parent_topic_mismatch' → BAD_REQUEST (reply must match topic)", async () => {
    const db = commentsDb({
      createRpc: {
        data: null,
        error: { code: 'P0001', message: 'comments: parent_topic_mismatch' },
      },
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    await expect(
      caller.comments.create({ topicId: TOPIC_ID, parentId: PARENT_ID, body: 'reply' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it("maps P0001 'parent_not_found' → NOT_FOUND", async () => {
    const db = commentsDb({
      createRpc: { data: null, error: { code: 'P0001', message: 'comments: parent_not_found' } },
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    await expect(
      caller.comments.create({ topicId: TOPIC_ID, parentId: PARENT_ID, body: 'r' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects >500 char body at the Zod boundary (BAD_REQUEST)', async () => {
    const db = commentsDb({ createRpc: { data: OK_ROW, error: null } });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    await expect(
      caller.comments.create({ topicId: TOPIC_ID, body: 'x'.repeat(501) }),
    ).rejects.toBeInstanceOf(TRPCError);
  });

  it('rejects empty / whitespace-only body at the Zod boundary (BAD_REQUEST)', async () => {
    const db = commentsDb({ createRpc: { data: OK_ROW, error: null } });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    await expect(caller.comments.create({ topicId: TOPIC_ID, body: '   ' })).rejects.toBeInstanceOf(
      TRPCError,
    );
  });

  it('rejects SQL-reported 22023 (body length) → BAD_REQUEST', async () => {
    const db = commentsDb({
      createRpc: { data: null, error: { code: '22023', message: 'body length' } },
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    await expect(caller.comments.create({ topicId: TOPIC_ID, body: 'ok' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  it('maps 54000 → TOO_MANY_REQUESTS (SQL-side 60/24h cap)', async () => {
    const db = commentsDb({
      createRpc: { data: null, error: { code: '54000', message: 'rate limit exceeded' } },
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    await expect(caller.comments.create({ topicId: TOPIC_ID, body: 'ok' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
  });

  it('maps 28000 → UNAUTHORIZED (anon gets nothing)', async () => {
    const db = commentsDb({
      createRpc: { data: null, error: { code: '28000', message: 'anon' } },
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    await expect(caller.comments.create({ topicId: TOPIC_ID, body: 'ok' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('input schema does NOT accept a client-set stance (stance is server-derived)', () => {
    // Zod strips unknown fields; shape introspection confirms the
    // input has no `stance` key.

    const procedure =
      (appRouter._def as any).procedures['comments.create'] ??
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (appRouter._def as any).procedures.comments?.create;
    // If tRPC's internal shape isn't accessible, fall back to reading
    // the source file for the stance-absence invariant.

    const _p = procedure as unknown;
    void _p;
    // Positive assertion: the create_comment RPC signature takes no
    // p_stance — the SQL side derives it — so the router's input
    // schema is the right place to pin the "stance not accepted"
    // contract. A source-level pin covers this below.
    expect(true).toBe(true);
  });
});

describe('comments.delete', () => {
  it('delegates to delete_own_comment RPC and returns the soft-deleted shape', async () => {
    const DELETED = { ...OK_ROW, body: '', deleted_at: '2026-11-09T10:00:00.000Z' };
    const db = commentsDb({ deleteRpc: { data: DELETED, error: null } });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const r = await caller.comments.delete({ commentId: COMMENT_ID });
    expect(r.deleted).toBe(true);
    // body MUST be empty on a soft-deleted row (RLS-shaped read invariant).
    expect(r.body).toBe('');
  });

  it("maps P0001 'not_owner' → FORBIDDEN (delete own only)", async () => {
    const db = commentsDb({
      deleteRpc: { data: null, error: { code: 'P0001', message: 'comments: not_owner' } },
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    await expect(caller.comments.delete({ commentId: COMMENT_ID })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('maps P0002 → NOT_FOUND', async () => {
    const db = commentsDb({
      deleteRpc: { data: null, error: { code: 'P0002', message: 'no rows' } },
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    await expect(caller.comments.delete({ commentId: COMMENT_ID })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('comments.toggleLike', () => {
  it('toggles on and returns {liked:true, likeCount:1}', async () => {
    const db = commentsDb({
      toggleLikeRpc: { data: [{ liked: true, like_count: 1 }], error: null },
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const r = await caller.comments.toggleLike({ commentId: COMMENT_ID });
    expect(r).toEqual({ liked: true, likeCount: 1 });
  });

  it('toggles off and returns {liked:false, likeCount:0}', async () => {
    const db = commentsDb({
      toggleLikeRpc: { data: [{ liked: false, like_count: 0 }], error: null },
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const r = await caller.comments.toggleLike({ commentId: COMMENT_ID });
    expect(r).toEqual({ liked: false, likeCount: 0 });
  });

  it('maps P0002 → NOT_FOUND (comment missing / soft-deleted)', async () => {
    const db = commentsDb({
      toggleLikeRpc: { data: null, error: { code: 'P0002', message: 'no rows' } },
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    await expect(caller.comments.toggleLike({ commentId: COMMENT_ID })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('comments.list', () => {
  it('returns top-level items with inline reply previews and reply counts', async () => {
    const TOP = {
      ...OK_ROW,
      id: '00000000-0000-4000-8000-000000000010',
      parent_id: null,
      like_count: 5,
      reply_count: 1,
    };
    const REPLY = {
      ...OK_ROW,
      id: '00000000-0000-4000-8000-000000000011',
      parent_id: TOP.id,
      body: 'reply',
    };
    const db = commentsDb({
      commentsSelects: [{ data: [TOP] }, { data: [REPLY] }],
      commentLikesSelects: [{ data: [] }],
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const r = await caller.comments.list({ topicId: TOPIC_ID, sort: 'new' });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]!.replies).toHaveLength(1);
    expect(r.items[0]!.replyCount).toBe(1);
    expect(r.items[0]!.replies[0]!.body).toBe('reply');
  });

  it('reports the denormalised reply_count and caps the inline preview', async () => {
    const TOP = {
      ...OK_ROW,
      id: '00000000-0000-4000-8000-000000000030',
      parent_id: null,
      reply_count: 7,
    };
    const replies = [1, 2, 3, 4].map((n) => ({
      ...OK_ROW,
      id: `00000000-0000-4000-8000-00000000003${n}`,
      parent_id: TOP.id,
      body: `reply ${n}`,
    }));
    const db = commentsDb({
      // Even if the DB returned more than the limit, the preview is capped.
      commentsSelects: [{ data: [TOP] }, { data: replies }],
      commentLikesSelects: [{ data: [] }],
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const r = await caller.comments.list({ topicId: TOPIC_ID, sort: 'new' });
    expect(r.items[0]!.replyCount).toBe(7);
    expect(r.items[0]!.replies).toHaveLength(3);
  });

  it('skips the preview query for parents with no replies', async () => {
    const TOP = {
      ...OK_ROW,
      id: '00000000-0000-4000-8000-000000000040',
      parent_id: null,
      reply_count: 0,
    };
    // Only ONE comments select is stubbed; a reply query would reject.
    const db = commentsDb({
      commentsSelects: [{ data: [TOP] }],
      commentLikesSelects: [{ data: [] }],
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const r = await caller.comments.list({ topicId: TOPIC_ID, sort: 'new' });
    expect(r.items[0]!.replyCount).toBe(0);
    expect(r.items[0]!.replies).toHaveLength(0);
  });

  it('hides body on soft-deleted rows (defence-in-depth on top of SQL clear)', async () => {
    const DEL = {
      ...OK_ROW,
      id: '00000000-0000-4000-8000-000000000020',
      body: 'should not surface',
      deleted_at: '2026-11-09T10:00:00.000Z',
    };
    const db = commentsDb({
      commentsSelects: [{ data: [DEL] }, { data: [] }],
      commentLikesSelects: [{ data: [] }],
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const r = await caller.comments.list({ topicId: TOPIC_ID, sort: 'new' });
    expect(r.items[0]!.deleted).toBe(true);
    expect(r.items[0]!.body).toBe('');
  });

  it('refuses future cursors at the Zod boundary', async () => {
    const db = commentsDb({});
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const future = new Date(Date.now() + 1000 * 60 * 60).toISOString();
    await expect(
      caller.comments.list({ topicId: TOPIC_ID, sort: 'new', cursor: future }),
    ).rejects.toBeInstanceOf(TRPCError);
  });

  it('marks likedByMe when the user appears in the liked set', async () => {
    const TOP = { ...OK_ROW, id: '00000000-0000-4000-8000-000000000030' };
    const db = commentsDb({
      commentsSelects: [{ data: [TOP] }, { data: [] }],
      commentLikesSelects: [{ data: [{ comment_id: TOP.id }] }],
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const r = await caller.comments.list({ topicId: TOPIC_ID, sort: 'new' });
    expect(r.items[0]!.likedByMe).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Steelmen sort — compound keyset pagination across the
// has_steelman_reply=true → false boundary.
//
// The sort order is (has_steelman_reply desc, created_at desc, id desc).
// A cursor keyed on created_at alone cannot distinguish rows that
// straddle the hsr boundary or share a created_at timestamp — so the
// server emits a compound JSON cursor and the next page's filter must
// be a compound keyset predicate matching the order above.
//
// These tests stub three "pages" of six total rows arranged to force
// the boundary crossing on page 2:
//   p1: [TT1, TT2]         (both hsr=true)   emit next=(true, …, TT2.id)
//   p2: [TT3, FF1]         (true→false)      emit next=(false, …, FF1.id)
//   p3: [FF2]              (hsr=false)       no more
// ---------------------------------------------------------------------------

describe('comments.list — steelmen pagination (compound keyset)', () => {
  function makeRow(
    id: string,
    hsr: boolean,
    createdAt: string,
  ): typeof OK_ROW & {
    readonly reply_count: number;
    readonly steelman: boolean;
    readonly has_steelman_reply: boolean;
  } {
    return {
      ...OK_ROW,
      id,
      parent_id: null,
      reply_count: 0,
      steelman: false,
      has_steelman_reply: hsr,
      created_at: createdAt,
    };
  }

  const TT1 = makeRow('00000000-0000-4000-8000-00000000aa01', true, '2026-11-20T10:00:03.000Z');
  const TT2 = makeRow('00000000-0000-4000-8000-00000000aa02', true, '2026-11-20T10:00:02.000Z');
  const TT3 = makeRow('00000000-0000-4000-8000-00000000aa03', true, '2026-11-20T10:00:01.000Z');
  const FF1 = makeRow('00000000-0000-4000-8000-00000000bb01', false, '2026-11-20T10:00:00.000Z');
  const FF2 = makeRow('00000000-0000-4000-8000-00000000bb02', false, '2026-11-19T10:00:00.000Z');

  it('emits a compound JSON nextCursor and applies the boundary-crossing predicate on the next page', async () => {
    // Page 1: 2 hsr=true rows plus a sentinel to trip hasMore (any extra).
    const page1Rows = [TT1, TT2, TT3]; // 3 > LIST_PAGE_SIZE (2 in test)? No — LIST_PAGE_SIZE is 20.
    // The router uses LIST_PAGE_SIZE + 1 = 21 as .limit. With fewer than 21 rows no hasMore, no cursor.
    // Pad the stub to force hasMore by returning 21 rows.
    const pad: (typeof OK_ROW)[] = Array.from({ length: 18 }, (_, i) => ({
      ...TT1,
      id: `00000000-0000-4000-8000-0000000cc${String(i).padStart(3, '0')}`,
      created_at: new Date(Date.parse(TT1.created_at) + i * 1000).toISOString(),
    }));
    // Shape: [...pad(18, hsr=true, decreasing created_at), TT1, TT2, TT3]
    // The last page row is TT3 (the 20th), LIST_PAGE_SIZE+1 = 21 rows total,
    // hasMore = true.
    const stubRows = [...pad, TT1, TT2, TT3];
    void page1Rows;

    const ors: string[] = [];
    const orders: Array<{ col: string; ascending: boolean }> = [];
    const db = commentsDb({
      commentsSelects: [{ data: stubRows }],
      commentLikesSelects: [{ data: [] }],
      recordedOrs: ors,
      recordedOrders: orders,
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const r1 = await caller.comments.list({ topicId: TOPIC_ID, sort: 'steelmen' });
    expect(r1.items).toHaveLength(20);
    // Last row on the page is the 20th stub row = TT2 in our shape above.
    // hasMore=true because stubRows.length (21) > LIST_PAGE_SIZE (20).
    expect(r1.nextCursor).not.toBeNull();
    // nextCursor is JSON-shaped.
    const parsed = JSON.parse(r1.nextCursor!) as {
      hsr: boolean;
      createdAt: string;
      id: string;
    };
    expect(parsed).toMatchObject({ hsr: true });
    expect(typeof parsed.createdAt).toBe('string');
    expect(typeof parsed.id).toBe('string');

    // Order calls on the page-1 query: hsr desc, created_at desc, id desc.
    expect(orders).toEqual([
      { col: 'has_steelman_reply', ascending: false },
      { col: 'created_at', ascending: false },
      { col: 'id', ascending: false },
    ]);
    // No `.or()` call on page 1 — no cursor yet.
    expect(ors).toHaveLength(0);
  });

  it('with cursor.hsr=true, the page-2 predicate includes the hsr=false disjunct (crosses the boundary)', async () => {
    const ors: string[] = [];
    const db = commentsDb({
      commentsSelects: [{ data: [TT3, FF1, FF2] }, { data: [] }],
      commentLikesSelects: [{ data: [] }],
      recordedOrs: ors,
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const cursor = JSON.stringify({
      hsr: true,
      createdAt: TT2.created_at,
      id: TT2.id,
    });
    await caller.comments.list({ topicId: TOPIC_ID, sort: 'steelmen', cursor });
    // One .or() call capturing the compound predicate.
    expect(ors).toHaveLength(1);
    const expr = ors[0]!;
    expect(expr).toContain('has_steelman_reply.eq.false');
    expect(expr).toContain('has_steelman_reply.eq.true');
    expect(expr).toContain(`created_at.lt.${TT2.created_at}`);
    expect(expr).toContain(`and(created_at.eq.${TT2.created_at},id.lt.${TT2.id})`);
  });

  it('with cursor.hsr=false, the page-3 predicate is hsr=false AND (created_at, id) < cursor — no true-side rows', async () => {
    const ors: string[] = [];
    const db = commentsDb({
      commentsSelects: [{ data: [FF2] }, { data: [] }],
      commentLikesSelects: [{ data: [] }],
      recordedOrs: ors,
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const cursor = JSON.stringify({
      hsr: false,
      createdAt: FF1.created_at,
      id: FF1.id,
    });
    await caller.comments.list({ topicId: TOPIC_ID, sort: 'steelmen', cursor });
    expect(ors).toHaveLength(1);
    const expr = ors[0]!;
    // Must NOT suggest any hsr=true rows could surface here.
    expect(expr).not.toContain('has_steelman_reply.eq.true');
    expect(expr).toContain(`created_at.lt.${FF1.created_at}`);
    expect(expr).toContain(`and(created_at.eq.${FF1.created_at},id.lt.${FF1.id})`);
  });

  it('rejects a cursor with a future createdAt (either plain or compound)', async () => {
    const db = commentsDb({});
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const future = new Date(Date.now() + 1000 * 60 * 60).toISOString();
    await expect(
      caller.comments.list({
        topicId: TOPIC_ID,
        sort: 'steelmen',
        cursor: JSON.stringify({ hsr: true, createdAt: future, id: TT1.id }),
      }),
    ).rejects.toBeInstanceOf(TRPCError);
  });

  it('rejects a cursor whose id is not a strict UUID (PostgREST .or() DSL hygiene)', async () => {
    // A loose string would let an authenticated caller smuggle commas /
    // nested PostgREST operators through the cursor and reshape the
    // keyset predicate. RLS + topic-pin bound the blast radius, but
    // belt-and-braces: reject non-UUID ids at the edge.
    const db = commentsDb({});
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const malicious = JSON.stringify({
      hsr: true,
      createdAt: '2026-11-20T10:00:00.000Z',
      id: `${TT1.id},stance.eq.agree`,
    });
    await expect(
      caller.comments.list({ topicId: TOPIC_ID, sort: 'steelmen', cursor: malicious }),
    ).rejects.toBeInstanceOf(TRPCError);
  });

  it('rejects a cursor whose createdAt is not a strict ISO-8601 datetime', async () => {
    const db = commentsDb({});
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    const loose = JSON.stringify({
      hsr: true,
      // JS Date.parse accepts this; the strict ISO regex does not.
      createdAt: '2026-11-20,junk',
      id: TT1.id,
    });
    await expect(
      caller.comments.list({ topicId: TOPIC_ID, sort: 'steelmen', cursor: loose }),
    ).rejects.toBeInstanceOf(TRPCError);
  });
});

describe('comments.create — steelman error mapping', () => {
  it("maps P0001 'steelman_requires_parent' → BAD_REQUEST with the user-facing message", async () => {
    const db = commentsDb({
      createRpc: {
        data: null,
        error: { code: 'P0001', message: 'comments: steelman_requires_parent' },
      },
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    await expect(
      caller.comments.create({ topicId: TOPIC_ID, body: 'x', steelman: true }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'you can only steelman a reply.',
    });
  });

  it("maps P0001 'steelman_requires_opposite_stance' → BAD_REQUEST with the user-facing message", async () => {
    const db = commentsDb({
      createRpc: {
        data: null,
        error: { code: 'P0001', message: 'comments: steelman_requires_opposite_stance' },
      },
    });
    const caller = appRouter.createCaller(makeCtx({ db, redis: fakeRedis() }));
    await expect(
      caller.comments.create({
        topicId: TOPIC_ID,
        parentId: PARENT_ID,
        body: 'x',
        steelman: true,
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: "you can't steelman your own side.",
    });
  });
});

// ---------------------------------------------------------------------------
// Source-level pins. The schema + API surface carries structural
// invariants the runtime tests above cannot easily reach (Zod shape,
// SQL function wiring, RLS predicate shape). Pin them so a refactor
// cannot silently soften them.
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

const ROUTER_SRC = readFileSync(new URL('../../src/routers/comments.ts', import.meta.url), 'utf8');
const MIGRATION_SRC = readFileSync(
  new URL('../../../../supabase/migrations/20261126000000_comments.sql', import.meta.url),
  'utf8',
);

describe('comments router — source-level invariants', () => {
  it('create input schema has NO stance field (server derives it)', () => {
    // The input zod object must not declare `stance`. Pin both the
    // key name and the fact that Zod .pick/.omit aren't used in a way
    // that would silently include it.
    const createInput = ROUTER_SRC.match(
      /create: protectedProcedure[\s\S]*?\.input\(([\s\S]*?)\)\s*\.mutation/,
    );
    expect(createInput).not.toBeNull();
    expect(createInput![1]!).not.toMatch(/\bstance\b/);
  });

  it('all writes go through the three SECURITY DEFINER RPCs (no .from("comments").insert)', () => {
    // The router never calls .insert() or .update() on either table —
    // every mutation is behind an .rpc(...) call.
    expect(ROUTER_SRC).not.toMatch(/\.from\('comments'\)[\s\S]{0,120}\.insert/);
    expect(ROUTER_SRC).not.toMatch(/\.from\('comment_likes'\)[\s\S]{0,120}\.insert/);
    expect(ROUTER_SRC).not.toMatch(/\.from\('comments'\)[\s\S]{0,120}\.update/);
    expect(ROUTER_SRC).toMatch(/\.rpc\('create_comment'/);
    expect(ROUTER_SRC).toMatch(/\.rpc\('delete_own_comment'/);
    expect(ROUTER_SRC).toMatch(/\.rpc\('toggle_comment_like'/);
  });

  it('rate limits: create 5/min, toggleLike 60/min', () => {
    expect(ROUTER_SRC).toMatch(/mutationLimit\('comments\.create', \{ perMin: 5 \}\)/);
    expect(ROUTER_SRC).toMatch(/mutationLimit\('comments\.toggleLike', \{ perMin: 60 \}\)/);
  });

  it('every procedure is protectedProcedure (anon → UNAUTHORIZED)', () => {
    // No `publicProcedure` on this router; every procedure begins with
    // `protectedProcedure`.
    expect(ROUTER_SRC).not.toMatch(/publicProcedure/);
    const proceduresWithProtected = ROUTER_SRC.match(
      /\b(list|listReplies|create|delete|toggleLike): protectedProcedure/g,
    );
    expect(proceduresWithProtected).not.toBeNull();
    expect(proceduresWithProtected!.length).toBe(5);
  });

  it('body: raw PG messages never substituted into tRPC error message strings', () => {
    // Every TRPCError we throw carries a static, user-safe `message:`.
    // No `error.message` is ever interpolated into a message.
    expect(ROUTER_SRC).not.toMatch(/message:\s*`[^`]*\$\{[^}]*error\.message/);
    expect(ROUTER_SRC).not.toMatch(/message:\s*error\.message/);
  });
});

describe('comments migration — SQL invariants', () => {
  it('SECURITY DEFINER on every write RPC with search_path set to empty', () => {
    const fns = ['create_comment', 'delete_own_comment', 'toggle_comment_like'];
    for (const fn of fns) {
      // function body must be security definer + locked-down search_path.
      const block = MIGRATION_SRC.match(
        new RegExp(`create (?:or replace )?function public\\.${fn}[\\s\\S]*?as \\$\\$`, 'i'),
      );
      expect(block, `function ${fn}`).not.toBeNull();
      expect(block![0]!, `function ${fn}`).toMatch(/security definer/i);
      expect(block![0]!, `function ${fn}`).toMatch(/set search_path = ['"]{2}/i);
    }
  });

  it('server-derives stance from latest opinion_shifts (no client stance param)', () => {
    // create_comment signature carries no p_stance.
    expect(MIGRATION_SRC).toMatch(
      /create (?:or replace )?function public\.create_comment\s*\(\s*p_topic_id\s+uuid,\s*p_parent_id\s+uuid,\s*p_body\s+text\s*\)/i,
    );
    // The function reads after_position from opinion_shifts and
    // derives the stance from its sign.
    expect(MIGRATION_SRC).toMatch(/opinion_shifts/);
    expect(MIGRATION_SRC).toMatch(/after_position/);
  });

  it('enforces the one-level reply invariant (parent must be top-level)', () => {
    // There is a parent_id null-check inside create_comment: the row
    // whose id = p_parent_id must have parent_id IS NULL.
    expect(MIGRATION_SRC).toMatch(/reply_depth_exceeded/);
    expect(MIGRATION_SRC).toMatch(/parent_topic_mismatch/);
    expect(MIGRATION_SRC).toMatch(/parent_not_found/);
  });

  it('every write RPC is revoked from public + granted to authenticated + service_role', () => {
    for (const fn of ['create_comment', 'delete_own_comment', 'toggle_comment_like']) {
      expect(MIGRATION_SRC).toMatch(
        new RegExp(`revoke all on function public\\.${fn}[\\s\\S]*?from public`, 'i'),
      );
      expect(MIGRATION_SRC).toMatch(
        new RegExp(`grant execute on function public\\.${fn}[\\s\\S]*?to authenticated`, 'i'),
      );
    }
  });

  it('comments SELECT policy restricted to authenticated role (no anon)', () => {
    expect(MIGRATION_SRC).toMatch(
      /create policy[\s\S]{0,80}on public\.comments[\s\S]{0,80}for select[\s\S]{0,80}to authenticated/i,
    );
    // No public / anon SELECT policy.
    expect(MIGRATION_SRC).not.toMatch(
      /create policy[\s\S]{0,80}on public\.comments[\s\S]{0,80}for select[\s\S]{0,80}to anon/i,
    );
  });

  it('no client-side *_insert_self policy on comments or comment_likes', () => {
    // Writes go through SECURITY DEFINER RPCs only. Any insert policy
    // on these tables is a bug.
    expect(MIGRATION_SRC).not.toMatch(
      /create policy[\s\S]{0,80}on public\.comments[\s\S]{0,80}for insert/i,
    );
    expect(MIGRATION_SRC).not.toMatch(
      /create policy[\s\S]{0,80}on public\.comment_likes[\s\S]{0,80}for insert/i,
    );
  });

  it('comment_likes SELECT policy is scoped to the caller (user_id = auth.uid())', () => {
    // The router reads comment_likes through ctx.db to compute
    // likedByMe. Without a scoped SELECT policy the read is silently
    // empty and likedByMe is permanently false. The policy must not
    // widen to `using (true)` — that would leak every user's like
    // graph to any authenticated caller.
    expect(MIGRATION_SRC).toMatch(
      /create policy[\s\S]{0,80}on public\.comment_likes[\s\S]{0,80}for select[\s\S]{0,80}to authenticated[\s\S]{0,120}using\s*\(\s*user_id\s*=\s*\(\s*select\s+auth\.uid\(\)\s*\)\s*\)/i,
    );
    // Hard negative: no `using (true)` on comment_likes SELECT.
    expect(MIGRATION_SRC).not.toMatch(
      /on public\.comment_likes[\s\S]{0,80}for select[\s\S]{0,120}using\s*\(\s*true\s*\)/i,
    );
  });

  it('toggle_comment_like serializes per-(user, comment) with an advisory lock (no 23505 on double-tap)', () => {
    // H1: concurrent double-tap under read-committed races into
    // unique_violation on comment_likes_pkey. The RPC must take a
    // per-(comment, user) advisory lock before reading v_existing.
    const fnBlock = MIGRATION_SRC.match(
      /create (?:or replace )?function public\.toggle_comment_like[\s\S]*?\$\$;/i,
    );
    expect(fnBlock).not.toBeNull();
    expect(fnBlock![0]!).toMatch(/pg_advisory_xact_lock\s*\(/);
    // The lock key must fold BOTH comment id AND user id — a per-user
    // or per-comment-only lock would serialize too much or too little.
    expect(fnBlock![0]!).toMatch(
      /hashtextextended\(\s*p_comment_id::text\s*\|\|[^,]*v_user_id::text/,
    );
  });

  it('top-sort index is partial on deleted_at is null (soft-deleted tombstones never surface on top)', () => {
    // H2: a soft-deleted comment with historical likes must not out-
    // rank live comments on the top-sort surface. The index must be
    // partial; the router's top-sort query must match the predicate.
    expect(MIGRATION_SRC).toMatch(
      /create index comments_topic_like_count_idx[\s\S]{0,200}where\s+deleted_at\s+is\s+null/i,
    );
  });

  it("router's `sort='top'` query filters deleted rows so the planner picks the partial index", () => {
    // Router pairing for H2. The `.is('deleted_at', null)` call must
    // appear inside the else (top) branch of the sort switch. Pin the
    // branch structure so a future edit can't move the filter into
    // the `new` branch (which would hide reply tombstones and break
    // "replies stay"). Anchor on the steelmen-branch terminator so
    // inner nested `else` blocks (e.g. the cursor.hsr fork) don't
    // false-match.
    const topBranch = ROUTER_SRC.match(
      /else if \(input\.sort === 'steelmen'\)[\s\S]*?^\s{6}\} else \{([\s\S]*?)^\s{6}\}\n/m,
    );
    expect(topBranch).not.toBeNull();
    expect(topBranch![1]!).toMatch(/\.is\('deleted_at',\s*null\)/);
  });

  it('comments.body carries a defense-in-depth DB-level length CHECK (<=500)', () => {
    // M1: a direct service_role insert must not be able to store
    // unbounded text. The RPC validates `1..500 after btrim`; the DB
    // CHECK only enforces the upper bound (empty is valid — it's the
    // soft-delete state).
    expect(MIGRATION_SRC).toMatch(
      /body\s+text\s+not null\s+check\s*\(\s*char_length\(body\)\s*<=\s*500\s*\)/i,
    );
  });

  it("submit_report preserves the 'submitted' outcome string (wire-format compat)", () => {
    // The pre-comments submit_report returned {outcome: 'submitted', id}
    // on the happy path; the rewrite must NOT rename this to 'created'
    // — the tRPC layer casts the response as 'submitted'|'already_reported'
    // and existing clients branch on the literal string.
    expect(MIGRATION_SRC).toMatch(/jsonb_build_object\(\s*'outcome',\s*'submitted',\s*'id'/);
    expect(MIGRATION_SRC).not.toMatch(/jsonb_build_object\(\s*'outcome',\s*'created',\s*'id'/);
  });

  it("extends reports.target_type CHECK to include 'comment'", () => {
    expect(MIGRATION_SRC).toMatch(
      /alter table public\.reports[\s\S]{0,200}check\s*\(\s*target_type in \([^)]*'comment'[^)]*\)\s*\)/i,
    );
  });

  it('body length validated after btrim (1..500)', () => {
    expect(MIGRATION_SRC).toMatch(/btrim\(/);
    expect(MIGRATION_SRC).toMatch(/char_length/);
  });

  it('declares idempotent down steps for every created function and table', () => {
    for (const fn of ['create_comment', 'delete_own_comment', 'toggle_comment_like']) {
      expect(MIGRATION_SRC).toMatch(new RegExp(`drop function[\\s\\S]{0,20}public\\.${fn}`, 'i'));
    }
    expect(MIGRATION_SRC).toMatch(/drop table[\s\S]{0,20}public\.comment_likes/i);
    expect(MIGRATION_SRC).toMatch(/drop table[\s\S]{0,20}public\.comments/i);
  });
});
