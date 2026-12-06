-- Migration: durable privy_provision enqueue
-- Up:   extend handle_new_user() to ALSO insert a scheduled_jobs row of
--       job_type='privy_provision' for every non-bot signup, in addition
--       to the existing pg_notify. Both consumers are idempotent against
--       wallets.privy_user_id, so a dual-fire is a no-op after the first
--       success. Rows accumulate when PRIVY_DURABLE_RETRY=false on the
--       workers process (the handler is not registered); when the flag
--       flips true, the scheduler drains the backlog through the normal
--       claim loop with retry + dead-letter.
-- Down: restore handle_new_user() to the 20261001050000 body (the newest
--       prior override — adds is_bot stamp, keeps pg_notify-only).
--
-- Base body: 20261001050000_users_is_bot_immutability.sql. This file
-- mirrors it verbatim and adds the scheduled_jobs insert next to the
-- pg_notify call. The is_bot column stamp on the public.users INSERT
-- is preserved — a regression there breaks the data-minimization sweep
-- bot-exclusion (data_minimization_sweep.test.sql M8).
--
-- Why both paths, not a cut-over: the existing pg_notify listener is the
-- live production path. Keeping it behind the flag means the durable
-- path can be enabled for one signup wave, verified against pg_notify's
-- behaviour, and rolled back with a flag flip. The second-phase PR drops
-- the pg_notify once the durable path has absorbed one bot-signup wave
-- without divergence.

begin;

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_is_bot boolean := coalesce(new.raw_app_meta_data->>'is_bot', 'false') = 'true';
begin
  insert into public.users (id, handle, is_bot)
  values (
    new.id,
    'citizen_' || substr(replace(new.id::text,'-',''), 1, 10),
    v_is_bot
  )
  on conflict (id) do nothing;

  insert into public.streaks (user_id) values (new.id)
  on conflict (user_id) do nothing;

  insert into public.wallets (user_id, provider, status)
  values (new.id, 'privy', 'active')
  on conflict (user_id) do nothing;

  insert into public.ap_transactions
    (user_id, delta, balance_after, reason, idempotency_key)
  values
    (new.id, 100, 100, 'admin_adjust', 'signup_grant:' || new.id::text)
  on conflict (idempotency_key) do nothing;

  if not v_is_bot then
    -- Existing pg_notify path — live production consumer.
    perform pg_notify('privy_provision', new.id::text);

    -- New durable path: enqueue a scheduled_jobs row. Deduped by the
    -- (job_type, target_user_id, idempotency_key) partial unique
    -- index, so a trigger re-fire (or a one-off signup replay) stays
    -- a single row. The handler is registered only when
    -- PRIVY_DURABLE_RETRY=true on the workers process; until then,
    -- rows sit pending without being claimed.
    insert into public.scheduled_jobs
      (job_type, idempotency_key, target_user_id, payload)
    values
      ('privy_provision', 'provision', new.id,
       jsonb_build_object('user_id', new.id::text))
    on conflict (job_type, target_user_id, idempotency_key)
      where target_user_id is not null do nothing;
  end if;

  return new;
end;
$$;

commit;

-- Down (reference, not auto-run):
--   -- restore handle_new_user() to 20261001050000's body: drop the
--   -- scheduled_jobs insert, keep is_bot + pg_notify.
