-- Migration: anon-callable RPC for the public /peek surface.
--
-- Up:   create security definer function
--         public.get_public_peek_drop()
--       returning today's published question-first Drop (id, drop_at,
--       question, context, the two short sides, primary source URL,
--       and additional sources). Grant execute to anon + authenticated.
-- Down: drop function public.get_public_peek_drop().
--
-- Why this exists:
--   /peek is the "look around first" off-ramp — ADDICTION_ARCHITECTURE
--   §10 (autonomy): an un-signed-in visitor can see what today's Drop
--   actually is before being asked to sign up. Until now, the route
--   required a session (see apps/web/app/peek/page.tsx on the parent
--   commit), which made CLAUDE.md's claim of "/peek is public" false
--   in practice. This RPC makes it true.
--
-- Return shape — NO user data, NO per-user state, NO split:
--
--   id, drop_at,
--   debate_question, debate_context,
--   debate_for_short, debate_against_short,
--   primary_source_url, additional_sources
--
--   We deliberately DO NOT return:
--     - headline / summary (longer-form content the question-first
--       surface no longer needs)
--     - fact_explainer (its shape is read-side validated in the feed
--       router; we keep that one audience alone to avoid duplicating
--       the validation rules here)
--     - is_block_exhausted, user_id, curation_mode, dedup_cluster_id
--       (operational / curation metadata, not user-visible)
--     - stance splits, comments, votes, any aggregate (the user's
--       brief: "no split, no comments")
--
-- Selection predicate:
--   is_drop = true           — curator has promoted this topic to Drop
--   drop_at IS NOT NULL      — a Drop row with no drop_at is a draft
--   drop_at <= now()         — a scheduled future Drop is NOT public yet
--   debate_question IS NOT NULL — only question-first Drops (legacy
--                               rows pre-20261206 carry NULL and would
--                               render as an empty card)
--
--   order by drop_at desc limit 1 — exactly today's Drop, or the most
--   recent one if today's hasn't fired yet. Matches the feed router's
--   current list semantics so /peek and the authed feed agree on what
--   "today's Drop" means.
--
-- Security posture:
--   * security definer, set search_path = '' — never executes with the
--     caller's schema search_path, never sees anon's RLS.
--   * revoke all from public, then grant execute to anon + authenticated
--     explicitly. service_role gets execute too so workers can assert
--     against this same contract in tests.
--   * stable + sql body — no plpgsql, no dynamic SQL, no user input
--     reaches a raised message (the function takes no arguments).
--   * No row-level aggregation or user-id-touching join. The columns
--     listed above are the entire output surface.
--
-- Rate-limiting:
--   Not enforced at the DB layer. PostgREST sits behind the /trpc gates
--   only when called via the API; a direct anon POST to
--   /rest/v1/rpc/get_public_peek_drop bypasses tRPC. The function is
--   cheap (single-row index-ordered read) and the output is public by
--   design — a scraper hitting it is downloading a copy of the page.
--   If abuse appears, add a Fastify-layer rate band on the public
--   peek route in apps/api (same shape as auth.session's public
--   IP-keyed band) rather than complicating this function.
--
-- Timestamp: 20261212000000 — reserved for this migration by the
--   operator. Strictly greater than the current prod max
--   (20261211000000 orphan_battle_reaper).

begin;

create or replace function public.get_public_peek_drop()
returns table (
  id uuid,
  drop_at timestamptz,
  debate_question text,
  debate_context text,
  debate_for_short text,
  debate_against_short text,
  primary_source_url text,
  additional_sources jsonb
)
language sql
security definer
set search_path = ''
stable
as $$
  select
    t.id,
    t.drop_at,
    t.debate_question,
    t.debate_context,
    t.debate_for_short,
    t.debate_against_short,
    t.primary_source_url,
    t.additional_sources
  from public.news_topics as t
  where t.is_drop = true
    and t.drop_at is not null
    and t.drop_at <= now()
    and t.debate_question is not null
    and t.debate_for_short is not null
    and t.debate_against_short is not null
  order by t.drop_at desc
  limit 1;
$$;

revoke all on function public.get_public_peek_drop() from public;
grant execute on function public.get_public_peek_drop() to anon, authenticated, service_role;

comment on function public.get_public_peek_drop() is
  'Public, anon-callable read of today''s published question-first Drop. Powers /peek. Returns a single-row SETOF with ONLY the question-first content (question, context, two short sides, sources) and no user-scoped data.';

commit;
