// orphan_battle_reaper handler.
//
// Phase 3 / Path B deferred: the in-process battle runner is the
// authoritative lifecycle driver for every status='live' battle, but
// a workers-process crash between "set live" and "flip to settled"
// orphans the battle at status='live' forever (CLAUDE.md "Phase 3
// queue mechanism" risk). This handler sweeps those orphans on a
// pg_cron tick and cancels them.
//
// Scope: CANCEL only. The reaper flips status to 'cancelled' and
// stamps ended_at; it does not call apply_ap_drafts. Rationale:
// entry_ap is currently recorded but not debited at launch
// (bp_insert_self dropped in #322 and no stake path is live yet).
// When entry_ap becomes a real stake, follow up by routing cancels
// through a refund RPC — the reaper stays the single sweep surface.
//
// Threshold: 30 minutes since started_at. The trivia battle lifecycle
// is bounded at ROUND_COUNT * ROUND_DURATION_MS (60s) so 30 min is
// 30× the normal ceiling. The open-debate flow has a longer wall
// clock but is also bounded; 30 min is a safe common floor. We
// deliberately prefer under-reaping (false negatives, a live battle
// stays live a bit longer) over over-reaping (false positives,
// cancelling a battle whose runner is mid-tick) — the runner's final
// settle UPDATE is guarded by `.eq('status', 'live')`, so a reaped
// battle that's actually still running will see the cancel claim
// stick and the runner's settle will be a no-op (zero rows).
//
// Idempotency: the handler is safe to re-run. A battle already
// flipped to 'cancelled' no longer matches the WHERE clause.

import { scrubMessage } from '@diktat/shared/alerts';

import type { JobHandler } from './scheduler.js';

// Battles older than this are considered orphaned. Keep high enough
// that an actively-running battle is never reaped; the trivia runner
// finishes in ~60s and the open-debate runner is also bounded.
export const ORPHAN_AGE_MINUTES = 30;

// Cap one tick's work — a backlog shouldn't block the scheduler for
// minutes. Any remaining orphans wait for the next 15-min tick.
const REAP_BATCH_LIMIT = 100;

interface OrphanRow {
  readonly id: string;
  readonly mode: string;
  readonly started_at: string | null;
  readonly created_at: string;
}

export const orphanBattleReaperHandler: JobHandler = async (_row, deps) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = deps.supabase as any;
  const cutoff = new Date(Date.now() - ORPHAN_AGE_MINUTES * 60 * 1000).toISOString();

  // Find orphans: status='live' AND (started_at IS NOT NULL AND
  // started_at < cutoff). Falls back to created_at when started_at is
  // null — a battle that never flipped past queued but is in a bad
  // status would still match on created_at age. (Pre-launch guard:
  // should not happen in practice, since matchmaker sets started_at
  // when it flips to live; included defensively.)
  const { data, error } = (await supabase
    .from('battles')
    .select('id, mode, started_at, created_at')
    .eq('status', 'live')
    .or(`started_at.lt.${cutoff},and(started_at.is.null,created_at.lt.${cutoff})`)
    .limit(REAP_BATCH_LIMIT)) as {
    data: OrphanRow[] | null;
    error: { message: string } | null;
  };

  if (error) {
    throw new Error(`orphan_battle_reaper.select: ${scrubMessage(error.message)}`);
  }

  const orphans = data ?? [];
  if (orphans.length === 0) {
    deps.logger.info({ event: 'orphan_battle_reaper.none_found' });
    return;
  }

  let cancelled = 0;
  let skipped = 0;
  for (const orphan of orphans) {
    // Claim-guarded cancel: only the attempt that still sees
    // status='live' wins. A concurrent settler (runner catching up,
    // another reaper worker) matches 0 rows and we increment skipped.
    const nowIso = new Date().toISOString();
    const { data: claimed, error: updateErr } = (await supabase
      .from('battles')
      .update({ status: 'cancelled', ended_at: nowIso })
      .eq('id', orphan.id)
      .eq('status', 'live')
      .select('id')) as {
      data: { id: string }[] | null;
      error: { message: string } | null;
    };

    if (updateErr) {
      // Don't throw on a single-row update failure — log it, keep
      // sweeping the rest. A persistent error on one battle
      // shouldn't orphan the other 99 for 15 min.
      deps.logger.error({
        event: 'orphan_battle_reaper.update_failed',
        battleId: orphan.id,
        message: scrubMessage(updateErr.message),
      });
      skipped += 1;
      continue;
    }

    if (!claimed || claimed.length === 0) {
      skipped += 1;
      continue;
    }

    cancelled += 1;
    deps.logger.info({
      event: 'orphan_battle_reaper.cancelled',
      battleId: orphan.id,
      mode: orphan.mode,
      startedAt: orphan.started_at,
      ageMinutes: orphan.started_at
        ? Math.floor((Date.now() - new Date(orphan.started_at).getTime()) / 60_000)
        : null,
    });
  }

  deps.logger.info({
    event: 'orphan_battle_reaper.done',
    found: orphans.length,
    cancelled,
    skipped,
  });
};
