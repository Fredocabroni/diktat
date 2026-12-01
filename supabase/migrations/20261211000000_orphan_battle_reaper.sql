-- Migration: orphan_battle_reaper
--
-- Up:
--   pg_cron entry that enqueues a public.scheduled_jobs row with
--   job_type='orphan_battle_reaper' every 15 minutes. The workers
--   handler (apps/workers/src/jobs/orphan-battle-reaper.ts) claims the
--   row and cancels battles whose status has been 'live' past a safe
--   threshold — a runner crash mid-battle that CLAUDE.md flags as the
--   Phase 3 Path-B queue mechanism risk: "if the workers process
--   crashes mid-battle, the battle is orphaned at status='live'
--   (acceptable for V1 dev/staging scale; manual reaper or periodic
--   sweep added when needed)". This migration adds that sweep.
--
--   The reaper only CANCELS orphans (flips status to 'cancelled' and
--   stamps ended_at); it does NOT call apply_ap_drafts. Rationale:
--   entry_ap is currently recorded on battle_participants but not
--   debited (bp_insert_self dropped in #322, pre-launch stake path
--   not yet live). When entry_ap becomes a real stake, follow up by
--   routing cancels through a refund RPC — the reaper handler stays
--   the single sweep surface.
--
--   Idempotency key is the 15-minute UTC bucket, so a cron re-tick in
--   the same bucket (e.g. a backfill after a workers outage) collapses
--   to one queued row via the existing unique index.
--
-- Down:
--   select cron.unschedule('orphan_battle_reaper_poll');
--
-- Timestamp 20261211000000 — strictly greater than the latest
-- migration on main at time of writing (20261207000000). The
-- sibling operators migration (20261210000000) is on its own
-- feature branch (#356) and merges independently; if it lands
-- first this still sorts cleanly after it.

begin;

-- cron.schedule(name, ...) is idempotent by name — re-running this
-- migration upserts the schedule rather than erroring.
select cron.schedule(
  'orphan_battle_reaper_poll',
  '*/15 * * * *',
  $cron$
    insert into public.scheduled_jobs (job_type, target_user_id, idempotency_key, payload)
    values (
      'orphan_battle_reaper',
      null,
      to_char(date_trunc('minute', now()) - make_interval(mins => extract(minute from now())::int % 15), 'YYYY-MM-DD"T"HH24:MI'),
      jsonb_build_object('tick_at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
    )
    on conflict (job_type, idempotency_key) where target_user_id is null
    do nothing;
  $cron$
);

commit;
