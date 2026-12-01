-- Migration: operators
--
-- Up:
--   (1) table public.operators — allowlist of user ids that may use
--       the /admin/reports surface. Replaces the OPERATOR_USER_IDS
--       env-only gate, so operator identity lives in prod state
--       rather than in source or in a dashboard that may be
--       unreachable (the inciting incident: the Vercel dashboard
--       OTP flow stopped delivering mail, leaving the launch team
--       with no way to set OPERATOR_USER_IDS without a code push).
--   (2) public.is_operator() returns boolean — SECURITY DEFINER,
--       `set search_path = ''`, grants execute to authenticated.
--       Looks up `auth.uid()` in public.operators. Any authed
--       session can self-check; nothing in the DB enumerates the
--       table without BYPASSRLS.
--
-- Access posture (same shape as the geoip blocks table):
--   * RLS enabled, zero user-facing policies.
--   * revoke all on the table from public, anon, authenticated.
--   * service_role continues to bypass RLS platform-side and
--     retains default public-schema grants (INSERT/UPDATE/DELETE)
--     so operator-rotation is done via a service-role write
--     (one-off script or a future operator-of-operators RPC),
--     never by a user session.
--   * No seed. The first operator row is inserted manually against
--     prod via service-role credentials once this migration has
--     applied. OPERATOR_USER_IDS stays in the web gate as an extra
--     allow so the surface stays reachable during that window.
--
-- Down:
--   drop function if exists public.is_operator();
--   drop table    if exists public.operators;
--
-- Timestamp 20261210000000 — strictly greater than prod max at
-- time of writing (20261207000000) and the latest local migration
-- (20261207000000_signup_us_territories).

begin;

create table public.operators (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table public.operators enable row level security;

-- Same lockdown pattern as public.geoip_country_blocks: no principal
-- other than service_role has any access to the table. All reads go
-- through is_operator(), which runs as the migration owner (SECURITY
-- DEFINER) and reveals only the caller's own membership.
revoke all on public.operators from public, anon, authenticated;

comment on table public.operators is
  'Operator allowlist for /admin/reports. RLS on, no policies; '
  'service_role writes it, is_operator() reads it under SECURITY '
  'DEFINER. OPERATOR_USER_IDS env remains an extra allow in the web '
  'gate — see apps/web/lib/operators.ts.';

create or replace function public.is_operator()
  returns boolean
  language sql
  stable
  security definer
  set search_path = ''
as $$
  select exists (
    select 1
    from public.operators
    where user_id = auth.uid()
  );
$$;

comment on function public.is_operator() is
  'Returns true when the current auth.uid() is in public.operators. '
  'SECURITY DEFINER + search_path lockdown — reveals only the caller''s '
  'own membership, never enumerates the table.';

revoke all on function public.is_operator() from public;
grant  execute on function public.is_operator() to authenticated, service_role;

commit;
