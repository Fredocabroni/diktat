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

rollback;
