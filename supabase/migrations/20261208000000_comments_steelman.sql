-- Migration: comments_steelman
--
-- Up:
--   * alter public.comments add column steelman boolean not null default false;
--     a steelman reply is one where the author restates the other side's
--     best case first. The flag is set by the author at write time.
--   * alter public.comments add column has_steelman_reply boolean not null default false;
--     denorm on top-level comments. true when any reply under this parent
--     is marked steelman. Maintained by an AFTER-INSERT trigger on comments
--     (replies never become unmarked, so no DELETE/UPDATE side needed in V1).
--     Drives the "steelmen first" sort without a correlated subquery per
--     page read.
--   * add CHECK comments_steelman_reply_only_chk:
--       steelman = false OR parent_id is not null
--     (a top-level comment cannot be a steelman — there is nothing to
--     steelman). Defence in depth below the RPC's P0001 check.
--   * create trigger comments_steelman_parent_mark_after: on INSERT of a
--     steelman reply, stamp the parent's has_steelman_reply = true.
--     The function is revoked from public + anon — it is only ever
--     invoked by the trigger (same owner), direct callers get nothing.
--   * drop the 3-arg public.create_comment(uuid, uuid, text);
--     create a 4-arg variant public.create_comment(uuid, uuid, text, boolean)
--     that is byte-for-byte the 20261202000000 body except:
--       - new p_steelman boolean default false argument
--       - when p_steelman = true: require a parent (P0001
--         'comments: steelman_requires_parent') and the parent's
--         stance must be non-null AND differ from the caller's
--         (P0001 'comments: steelman_requires_opposite_stance').
--         A null parent stance fails closed — we can't prove opposite.
--       - insert carries the steelman value.
--   * Grants on the new signature mirror the prior function:
--     revoke from public/anon, grant execute to authenticated and
--     service_role.
--
-- Down:
--   drop function public.create_comment(uuid, uuid, text, boolean);
--   recreate the 3-arg public.create_comment body from
--   20261202000000 (byte-for-byte), with its revoke/grant lines;
--   drop trigger comments_steelman_parent_mark_after on public.comments;
--   drop function public.comments_steelman_parent_mark();
--   drop constraint public.comments.comments_steelman_reply_only_chk;
--   alter table public.comments drop column has_steelman_reply;
--   alter table public.comments drop column steelman.
--
-- SQLSTATE additions (tRPC layer maps these):
--   P0001 'comments: steelman_requires_parent'
--   P0001 'comments: steelman_requires_opposite_stance'
--
-- Timestamp: 20261208000000 — strictly after the newest prod migration
-- (20261206000000). Applies cleanly after 20261207000000 (signup
-- territories) regardless of merge order — the two PRs touch disjoint
-- objects (signup hook vs. comments table).

begin;

-- ---------------------------------------------------------------------
-- 1) Columns + CHECK.
-- ---------------------------------------------------------------------

alter table public.comments
  add column steelman boolean not null default false;

alter table public.comments
  add column has_steelman_reply boolean not null default false;

alter table public.comments
  add constraint comments_steelman_reply_only_chk
  check (steelman = false or parent_id is not null);

comment on column public.comments.steelman is
  'When true, the comment is a steelman reply — the author restates '
  'the opposite side''s best case first. Only valid on replies to '
  'comments with the opposite stance; enforced by public.create_comment.';

comment on column public.comments.has_steelman_reply is
  'Denorm on top-level rows. True when any reply under this parent '
  'has steelman = true. Maintained by comments_steelman_parent_mark; '
  'drives the "steelmen first" list sort without a per-page subquery.';

-- ---------------------------------------------------------------------
-- 2) Parent-stamping trigger.
-- ---------------------------------------------------------------------

create function public.comments_steelman_parent_mark()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' and new.parent_id is not null and new.steelman = true then
    update public.comments
       set has_steelman_reply = true
     where id = new.parent_id;
  end if;
  return new;
end;
$$;

revoke all on function public.comments_steelman_parent_mark() from public, anon;

create trigger comments_steelman_parent_mark_after
  after insert on public.comments
  for each row execute function public.comments_steelman_parent_mark();

-- ---------------------------------------------------------------------
-- 3) Swap the create_comment signature.
-- ---------------------------------------------------------------------

drop function public.create_comment(uuid, uuid, text);

create function public.create_comment(
  p_topic_id  uuid,
  p_parent_id uuid,
  p_body      text,
  p_steelman  boolean default false
)
returns public.comments
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id        uuid := auth.uid();
  v_body           text;
  v_handle         extensions.citext;
  v_after_position smallint;
  v_stance         text;
  v_parent_topic   uuid;
  v_parent_parent  uuid;
  v_parent_stance  text;
  v_topic_exists   boolean;
  v_recent_count   integer;
  v_block_reason   text;
  v_row            public.comments;
begin
  if v_user_id is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  v_body := btrim(coalesce(p_body, ''));
  if char_length(v_body) < 1 or char_length(v_body) > 500 then
    raise exception 'comments: body length out of range (1..500)'
      using errcode = '22023';
  end if;

  v_block_reason := public._comment_body_blocked(v_body);
  if v_block_reason is not null then
    raise exception 'comments: body_blocked_%', v_block_reason
      using errcode = '23514';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(v_user_id::text, 42)
  );

  select count(*) into v_recent_count
    from public.comments
   where user_id = v_user_id
     and created_at > now() - interval '24 hours';
  if v_recent_count >= 60 then
    raise exception 'comments: rate limit exceeded (60 / 24h)'
      using errcode = '54000';
  end if;

  select exists (select 1 from public.news_topics where id = p_topic_id)
    into v_topic_exists;
  if not v_topic_exists then
    raise exception 'topic not found' using errcode = 'P0002';
  end if;

  select after_position into v_after_position
    from public.opinion_shifts
   where user_id  = v_user_id
     and topic_id = p_topic_id
   order by created_at desc
   limit 1;
  if v_after_position is null or v_after_position = 0 then
    raise exception 'comments: no_locked_stance' using errcode = 'P0001';
  end if;
  v_stance := case when v_after_position > 0 then 'agree' else 'disagree' end;

  if p_parent_id is not null then
    select topic_id, parent_id, stance
      into v_parent_topic, v_parent_parent, v_parent_stance
      from public.comments
     where id = p_parent_id;
    if v_parent_topic is null then
      raise exception 'comments: parent_not_found' using errcode = 'P0001';
    end if;
    if v_parent_topic <> p_topic_id then
      raise exception 'comments: parent_topic_mismatch' using errcode = 'P0001';
    end if;
    if v_parent_parent is not null then
      raise exception 'comments: reply_depth_exceeded' using errcode = 'P0001';
    end if;
  end if;

  -- Steelman gates. Must be a reply; parent stance must be opposite
  -- the caller's stance. The caller's stance was already resolved
  -- from opinion_shifts above (v_stance). A null parent stance
  -- (parent author never locked, legacy row) fails closed — we cannot
  -- prove opposite, so refuse.
  if p_steelman = true then
    if p_parent_id is null then
      raise exception 'comments: steelman_requires_parent'
        using errcode = 'P0001';
    end if;
    if v_parent_stance is null or v_parent_stance = v_stance then
      raise exception 'comments: steelman_requires_opposite_stance'
        using errcode = 'P0001';
    end if;
  end if;

  select u.handle into v_handle
    from public.users u where u.id = v_user_id;
  if v_handle is null then
    raise exception 'user profile missing' using errcode = 'P0001';
  end if;

  insert into public.comments (
    topic_id, parent_id, user_id, handle, stance, body, steelman
  )
  values (
    p_topic_id, p_parent_id, v_user_id, v_handle, v_stance, v_body,
    coalesce(p_steelman, false)
  )
  returning * into v_row;

  return v_row;
end;
$$;

revoke all on function public.create_comment(uuid, uuid, text, boolean)        from public, anon;
grant execute on function public.create_comment(uuid, uuid, text, boolean)     to authenticated, service_role;

comment on function public.create_comment(uuid, uuid, text, boolean) is
  'Insert a comment or reply on behalf of auth.uid(). Enforces the '
  'full invariant set: locked stance (non-zero latest opinion_shifts '
  'after_position), one-level replies, same-topic parent, 1..500 char '
  'body, 60/24h rolling cap, safety pre-check. When p_steelman=true, '
  'requires a parent AND the parent''s stance must differ from the '
  'caller''s stance (the author restates the opposite side''s best '
  'case). SECURITY DEFINER; execute granted to authenticated and '
  'service_role only.';

commit;
