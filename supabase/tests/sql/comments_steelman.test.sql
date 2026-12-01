-- Behavioural test for migration 20261208000000: comments_steelman.
--
-- Pins the 3-positional `create_comment(uuid, uuid, text)` call to
-- steelman = false. Postgres resolves the 3-arg call against the new
-- 4-arg signature `(uuid, uuid, text, boolean default false)` by
-- supplying the default for the trailing param — this test guards
-- against a future accidental removal of that default (which would
-- turn every existing 3-arg call site into a hard error).
--
--   S1  3-positional call → insert succeeds with steelman = false
--       AND the row's `has_steelman_reply` denorm stays false (not
--       a reply, so the parent-stamping trigger is a no-op).
--   S2  cross-stance 4-positional call → reply succeeds with
--       steelman = true AND the parent's has_steelman_reply flips
--       to true via the trigger.
--   S3  same-stance 4-positional call → P0001
--       'comments: steelman_requires_opposite_stance'.

begin;

-- Fixtures: one user with a locked (agree) stance on one topic.
do $$
declare
  v_uid uuid := gen_random_uuid();
  v_tid uuid := gen_random_uuid();
begin
  insert into auth.users (id, email, encrypted_password, created_at, updated_at)
    values (v_uid, 'sm-posi@example.com', '', now(), now());
  insert into public.users (id, handle, current_ap, created_at)
    values (v_uid, ('sm' || substr(replace(v_uid::text, '-', ''), 1, 8))::extensions.citext, 100, now())
    on conflict (id) do update set handle = excluded.handle;
  insert into public.news_topics (id, slug, headline, published_at, is_drop, drop_at)
    values (v_tid, ('sm-topic-' || substr(replace(v_tid::text, '-', ''), 1, 8))::extensions.citext,
            'Steelman back-compat topic', now(), true, now());
  insert into public.opinion_shifts (user_id, topic_id, before_position, after_position, created_at)
    values (v_uid, v_tid, 0, 1, now());
  perform set_config('tests.sm_uid', v_uid::text, true);
  perform set_config('tests.sm_tid', v_tid::text, true);
end $$;

-- S1 — 3-positional create_comment(uuid, uuid, text) stays callable
-- after migration 20261208000000 and binds p_steelman := false.
do $$
declare
  v_uid uuid := current_setting('tests.sm_uid')::uuid;
  v_tid uuid := current_setting('tests.sm_tid')::uuid;
  v_row public.comments;
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_uid::text, 'role', 'authenticated')::text,
    true);
  select * into v_row
    from public.create_comment(v_tid, null, 'a plain top-level comment.');
  if v_row.steelman is distinct from false then
    raise exception 'S1 FAIL: expected steelman=false from 3-positional call, got %', v_row.steelman;
  end if;
  if v_row.has_steelman_reply is distinct from false then
    raise exception 'S1 FAIL: expected has_steelman_reply=false on a top-level row, got %',
      v_row.has_steelman_reply;
  end if;
  raise notice 'S1 PASS: 3-positional create_comment bound p_steelman := false';
end $$;

-- S2 — opposite-side reply with p_steelman=true succeeds AND stamps the
-- parent's has_steelman_reply via the trigger.
do $$
declare
  v_uid1 uuid := current_setting('tests.sm_uid')::uuid;  -- agrees
  v_uid2 uuid := gen_random_uuid();                      -- disagrees
  v_tid  uuid := current_setting('tests.sm_tid')::uuid;
  v_parent public.comments;
  v_reply  public.comments;
  v_parent_after public.comments;
begin
  -- Second user with a locked disagree stance on the same topic.
  insert into auth.users (id, email, encrypted_password, created_at, updated_at)
    values (v_uid2, 'sm-neg@example.com', '', now(), now());
  insert into public.users (id, handle, current_ap, created_at)
    values (v_uid2, ('sm2' || substr(replace(v_uid2::text, '-', ''), 1, 8))::extensions.citext, 100, now())
    on conflict (id) do update set handle = excluded.handle;
  insert into public.opinion_shifts (user_id, topic_id, before_position, after_position, created_at)
    values (v_uid2, v_tid, 0, -1, now());

  -- User 1 (agrees) posts a fresh top-level comment as the parent.
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_uid1::text, 'role', 'authenticated')::text, true);
  select * into v_parent
    from public.create_comment(v_tid, null, 'parent from agrees.');

  -- User 2 (disagrees) replies with p_steelman=true — opposite side.
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_uid2::text, 'role', 'authenticated')::text, true);
  select * into v_reply
    from public.create_comment(v_tid, v_parent.id, 'their best case.', true);

  if v_reply.steelman is distinct from true then
    raise exception 'S2 FAIL: expected steelman=true on cross-stance reply, got %', v_reply.steelman;
  end if;

  -- Trigger must have stamped the parent.
  select * into v_parent_after from public.comments where id = v_parent.id;
  if v_parent_after.has_steelman_reply is distinct from true then
    raise exception 'S2 FAIL: expected parent has_steelman_reply=true after trigger, got %',
      v_parent_after.has_steelman_reply;
  end if;

  raise notice 'S2 PASS: cross-stance steelman reply + trigger stamp';
end $$;

-- S3 — same-side reply with p_steelman=true raises P0001.
do $$
declare
  v_uid1 uuid := current_setting('tests.sm_uid')::uuid;  -- agrees
  v_uid3 uuid := gen_random_uuid();                      -- also agrees
  v_tid  uuid := current_setting('tests.sm_tid')::uuid;
  v_parent public.comments;
  v_caught text := null;
begin
  insert into auth.users (id, email, encrypted_password, created_at, updated_at)
    values (v_uid3, 'sm-pos2@example.com', '', now(), now());
  insert into public.users (id, handle, current_ap, created_at)
    values (v_uid3, ('sm3' || substr(replace(v_uid3::text, '-', ''), 1, 8))::extensions.citext, 100, now())
    on conflict (id) do update set handle = excluded.handle;
  insert into public.opinion_shifts (user_id, topic_id, before_position, after_position, created_at)
    values (v_uid3, v_tid, 0, 1, now());

  perform set_config('request.jwt.claims',
    json_build_object('sub', v_uid1::text, 'role', 'authenticated')::text, true);
  select * into v_parent
    from public.create_comment(v_tid, null, 'another parent from agrees.');

  perform set_config('request.jwt.claims',
    json_build_object('sub', v_uid3::text, 'role', 'authenticated')::text, true);
  begin
    perform public.create_comment(v_tid, v_parent.id, 'me too.', true);
    raise exception 'S3 FAIL: expected P0001 on same-side steelman reply, nothing raised';
  exception
    when sqlstate 'P0001' then
      v_caught := sqlerrm;
  end;

  if v_caught is null or position('steelman_requires_opposite_stance' in v_caught) = 0 then
    raise exception 'S3 FAIL: expected steelman_requires_opposite_stance, got %', v_caught;
  end if;

  raise notice 'S3 PASS: same-side steelman blocked';
end $$;

rollback;
