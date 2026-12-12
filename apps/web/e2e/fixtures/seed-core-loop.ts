// Seed fixture for the core-loop E2E spec.
//
// Idempotent: deletes any existing is_drop=true news_topics and their
// child rows, then creates one published question-first Drop + one
// secondary user (user B) who has already voted disagree and posted a
// top-level comment. The authenticated test user (user A, minted by
// global-setup.ts) votes agree in the spec and steelman-replies to
// user B's comment.
//
// # Hard invariant: LOCAL SUPABASE ONLY
//
// Reuses the same NEXT_PUBLIC_SUPABASE_URL localhost allowlist as
// global-setup.ts. A service_role key is required. See
// apps/web/e2e/README.md for the four-gate contract.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { assertLocalSupabaseUrl } from '../global-setup';

const USER_B_EMAIL = 'e2e+userb@diktat.test';

/** Question-first Drop fields match migration
 *  20261206000000_news_topics_debate_fields: all four non-null +
 *  debate_question must end with '?'. */
const QUESTION = 'Should a Playwright-seeded Drop count as real evidence?';
const CONTEXT = 'A synthetic Drop seeded for E2E; routed to the question-first layout.';
const FOR_SHORT = 'Yes — fixtures mirror prod rows exactly.';
const AGAINST_SHORT = 'No — fixtures skip the publish pipeline.';

export interface SeededCoreLoop {
  readonly topicId: string;
  readonly topicSlug: string;
  readonly userBId: string;
  readonly userBHandle: string;
  readonly userBCommentId: string;
}

/** Resolve an auth.users row's id by email. Paged listUsers scan —
 *  fine for the handful of test accounts in a local Supabase. Returns
 *  null when no match. */
async function resolveAuthUserIdByEmail(
  admin: SupabaseClient,
  email: string,
): Promise<string | null> {
  const needle = email.toLowerCase();
  for (let page = 1; page <= 10; page++) {
    const res = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (res.error) {
      throw new Error(`seed-core-loop: listUsers failed: ${res.error.message}`);
    }
    const match = res.data.users.find((u) => (u.email ?? '').toLowerCase() === needle);
    if (match) return match.id;
    if (res.data.users.length < 200) return null;
  }
  return null;
}

/** Build a service-role admin client. Hostname is validated against
 *  the same localhost allowlist as global-setup.ts. */
function makeAdmin(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url) throw new Error('seed-core-loop: NEXT_PUBLIC_SUPABASE_URL is required');
  if (!serviceRoleKey) throw new Error('seed-core-loop: SUPABASE_SERVICE_ROLE_KEY is required');
  assertLocalSupabaseUrl(url);
  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export async function seedCoreLoop(): Promise<SeededCoreLoop> {
  const admin = makeAdmin();

  // 0. Stamp user A (PLAYWRIGHT_TEST_EMAIL — the Playwright-authed
  //    session) past both the age-attest + onboarding gates so the
  //    (app) layout stops redirecting. The layout's gate order is
  //    age_blocked_at → age_verified_at → onboarded_at; a human
  //    signup normally walks /onboard/age before /onboard/welcome,
  //    and global-setup skips both flows, so we stamp both here.
  //    email lives on auth.users, not public.users, so resolve the id
  //    first then stamp public.users by id.
  const testEmail = process.env.PLAYWRIGHT_TEST_EMAIL;
  if (!testEmail) {
    throw new Error('seed-core-loop: PLAYWRIGHT_TEST_EMAIL is required');
  }
  const userAId = await resolveAuthUserIdByEmail(admin, testEmail);
  if (userAId === null) {
    throw new Error(
      `seed-core-loop: user A auth row missing for ${testEmail} — global-setup must run first`,
    );
  }
  const nowIso = new Date().toISOString();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const onboardStamp = await (admin as any)
    .from('users')
    .update({ onboarded_at: nowIso, age_verified_at: nowIso })
    .eq('id', userAId);
  if (onboardStamp.error) {
    throw new Error(
      `seed-core-loop: stamp onboarded_at + age_verified_at on user A failed: ${onboardStamp.error.message}`,
    );
  }

  // 1. Idempotently create user B. The handle_new_user trigger mints
  //    the public.users row + handle on first run.
  const create = await admin.auth.admin.createUser({
    email: USER_B_EMAIL,
    email_confirm: true,
  });
  if (create.error && !/already (been )?registered/i.test(create.error.message)) {
    throw new Error(`seed-core-loop: createUser(userB) failed: ${create.error.message}`);
  }

  // 2. Look up user B's id via auth.users, then handle via public.users.
  const userBId = await resolveAuthUserIdByEmail(admin, USER_B_EMAIL);
  if (userBId === null) {
    throw new Error('seed-core-loop: user B auth row missing after createUser');
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const userBPublic = (await (admin as any)
    .from('users')
    .select('handle')
    .eq('id', userBId)
    .maybeSingle()) as {
    data: { handle: string } | null;
    error: { message: string } | null;
  };
  if (userBPublic.error || !userBPublic.data) {
    throw new Error(
      `seed-core-loop: user B public.users lookup failed: ${userBPublic.error?.message ?? 'not found'}`,
    );
  }
  const userBHandle = userBPublic.data.handle;

  // 3. Wipe any existing is_drop=true news_topics. Children
  //    (opinion_shifts, comments, comment_likes) cascade on delete.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wipe = await (admin as any).from('news_topics').delete().eq('is_drop', true);
  if (wipe.error) {
    throw new Error(`seed-core-loop: wipe is_drop rows failed: ${wipe.error.message}`);
  }

  // 4. Insert the Drop. `slug` is citext + unique, so stamp a
  //    timestamp suffix to keep re-runs unique even if the wipe
  //    races a trigger.
  const slug = `e2e-core-loop-${Date.now()}`;
  const dropAtIso = new Date(Date.now() - 60_000).toISOString();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const topicInsert = (await (admin as any)
    .from('news_topics')
    .insert({
      slug,
      headline: 'E2E seed: question-first Drop',
      summary: 'Seeded for Playwright. Not a real news event.',
      primary_source_url: null,
      category: 'policy',
      published_at: dropAtIso,
      drop_at: dropAtIso,
      is_drop: true,
      debate_question: QUESTION,
      debate_context: CONTEXT,
      debate_for_short: FOR_SHORT,
      debate_against_short: AGAINST_SHORT,
    })
    .select('id')
    .single()) as { data: { id: string } | null; error: { message: string } | null };
  if (topicInsert.error || !topicInsert.data) {
    throw new Error(
      `seed-core-loop: news_topics insert failed: ${topicInsert.error?.message ?? 'no row'}`,
    );
  }
  const topicId = topicInsert.data.id;

  // 5. User B votes disagree (after_position = -1).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const shift = await (admin as any).from('opinion_shifts').insert({
    user_id: userBId,
    topic_id: topicId,
    before_position: 0,
    after_position: -1,
  });
  if (shift.error) {
    throw new Error(`seed-core-loop: opinion_shifts insert failed: ${shift.error.message}`);
  }

  // 6. User B posts a top-level disagree comment. Direct insert
  //    bypasses the create_comment RPC (which needs auth.uid()); RLS
  //    is bypassed by service_role. The denorm handle is set from
  //    public.users.handle so later renders match.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const commentInsert = (await (admin as any)
    .from('comments')
    .insert({
      topic_id: topicId,
      parent_id: null,
      user_id: userBId,
      handle: userBHandle,
      stance: 'disagree',
      body: 'E2E seed: this fixture row is why Drops need real sources.',
    })
    .select('id')
    .single()) as { data: { id: string } | null; error: { message: string } | null };
  if (commentInsert.error || !commentInsert.data) {
    throw new Error(
      `seed-core-loop: comments insert failed: ${commentInsert.error?.message ?? 'no row'}`,
    );
  }

  return {
    topicId,
    topicSlug: slug,
    userBId,
    userBHandle,
    userBCommentId: commentInsert.data.id,
  };
}
