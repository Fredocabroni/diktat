# Insert-policy sweep — 2026-12-01

Re-run of the sweep described in `CLAUDE.md` § **Data writes: RLS vs SECURITY DEFINER RPC**. Enumerates every live client-facing `for insert` RLS policy on `main` and re-classifies against the H3 shape (coupled-invariant writes RLS `with check` cannot express).

Previous sweep: `docs/audits/2026-11-insert-policy-sweep.md`. This one is the next-tick audit per the CLAUDE.md rule: _"re-run this after adding any table or insert policy."_

## Method

1. `grep -rniE "create policy .*insert_self" supabase/migrations/*.sql`.
2. For every `*_insert_self` row (and the `trivia_a_no_direct_insert` deny row), check whether a later migration dropped it.
3. For each still-live policy, read the `with check`, the code callers, and any `AFTER INSERT` triggers. Classify as **INERT**, **DENY-by-design**, or **H3-SHAPED**.
4. Diff the surviving set against the Nov-10 sweep to spot any new addition.

## Live policies on `main` (2026-12-01)

| #   | Table                            | Policy                                | `with check`                                                                             | Verdict              |
| --- | -------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------- |
| 1   | `public.sessions`                | `sessions_insert_self`                | `is_self(user_id) and started_at <= now() and started_at >= now() - interval '1 minute'` | **INERT**            |
| 2   | `public.tribe_memberships`       | `tribe_memberships_insert_self`       | `is_self(user_id) and weekly_ap = 0 and is_primary = false`                              | **INERT**            |
| 3   | `public.user_push_subscriptions` | `user_push_subscriptions_insert_self` | `is_self(user_id)`                                                                       | **INERT**            |
| 4   | `public.trivia_answers`          | `trivia_a_no_direct_insert`           | `false`                                                                                  | **DENY — by design** |

Dropped previously (audit trail; no longer a live surface):

- `predictions_insert_self` → dropped `20260729120000` (PR #107, the H3 reference).
- `debate_votes_insert_self` → dropped `20260730120000` (PR #114).
- `opinion_shifts_insert_self` → dropped `20261010100000`.
- `bp_insert_self` → dropped `20261127000000` (F1 of the Nov sweep).
- `debate_args_insert_self` → dropped `20261128000000` (F2 of the Nov sweep).

## Findings

**None.** No new H3-shaped policy has been introduced since `2026-11-10`.

Delta against the Nov sweep:

- `bp_insert_self` and `debate_args_insert_self` have landed as dropped (as expected — those were F1/F2).
- No new `for insert to authenticated` policy has been added by any migration between `20261111000000` and `20261207000000` (checked with `grep -niE "create policy .*for insert" supabase/migrations/2026111*.sql supabase/migrations/202612*.sql` — zero matches).
- The 2026-12 branch that will land after this sweep (`feat/operators-db`, migration `20261210000000`) creates `public.operators` with **RLS on, zero policies, revoked from public/anon/authenticated** — no `for insert to authenticated` policy; writes are service-role only. Already compliant.
- `feat/battle-reaper` (`20261211000000`) adds a pg_cron + enqueue only — no new table, no new policy.

## Per-row re-verification

### `sessions_insert_self` — still INERT

**Table:** `public.sessions` (migration `20260420090002`).
**`with check`:** `is_self(user_id) AND started_at <= now() AND started_at >= now() - interval '1 minute'`.

A session row is a soft client-ping used for last-active and no-show detection. No AP debit, no server-authoritative value, no trigger with an economy side-effect fires on `AFTER INSERT`. The 1-minute `started_at` guardband pins the row to a near-present clock so a client cannot backfill arbitrary history. The row's only downstream read is `sessions_close_only_update` (`20260618200000`) which is itself a close-only UPDATE path. **INERT.**

### `tribe_memberships_insert_self` — still INERT

**Table:** `public.tribe_memberships` (migration `20260420090006`).
**`with check`:** `is_self(user_id) AND weekly_ap = 0 AND is_primary = false`.

A membership row is a tribe-pick outcome. `with check` pins both the AP accumulator and the primary-tribe flag at insert time, so a client cannot self-promote. The only elevation to `is_primary = true` is the service-role path (onboarding + primary-tribe rotation). No `AFTER INSERT` trigger with an economy effect. **INERT.**

### `user_push_subscriptions_insert_self` — still INERT

**Table:** `public.user_push_subscriptions` (migration `20260615120000`).
**`with check`:** `is_self(user_id)`.

A subscription row carries a PushSubscription + endpoint, no AP, no server-authoritative value. The push-delivery worker reads these under service-role and the `last_delivered_at` / `disabled_at` columns are explicitly service-role-only (no UPDATE policy). A hostile client can only register their own endpoint; no coupled state change downstream. **INERT.**

### `trivia_a_no_direct_insert` — still DENY-by-design

**Table:** `public.trivia_answers` (migration `20260618180000`).
**`with check`:** `false`.

By design: all trivia-answer writes go through the service-role runner. The policy exists to make RLS's deny-by-default posture explicit so a future "let users insert their own answers" misstep forces an explicit policy change. **DENY — by design.**

## Next-sweep trigger

Per CLAUDE.md: re-run this sweep _the next time a migration lands a new `for insert to (authenticated|anon)` policy, OR the next time an existing policy's `with check` is widened_. The grep in Method §1 is the full enumeration — run it, diff against this table, classify the delta.

Recent no-op surfaces worth remembering (so a future sweep doesn't re-litigate):

- **PR #311 / `20261126000000_comments.sql`** — comments + comment_likes. Writes are RPC-only (`create_comment`, `toggle_comment_like`). No client insert policy at all.
- **PR #322 / `20261127000000_drop_bp_insert_self.sql`** — F1 drop. Nothing to re-check.
- **PR #323 / `20261128000000_debate_args_submit_rpc.sql`** — F2 fix. `submit_debate_argument` RPC + drop of `debate_args_insert_self`.
- **`20261130000000_moderation_queue.sql`** — operator moderation surface. Writes are service-role + three admin RPCs (`admin_dismiss_report`, `admin_hide_comment`, `admin_ban_from_commenting`). No client insert policy.
- **`20261210000000_operators.sql`** (this PR cycle) — operators allowlist. RLS on, zero policies. Writes are service-role only.
