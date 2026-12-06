// scheduled_jobs handler wrapping the existing in-process
// handlePrivyProvision. Registered only when PRIVY_DURABLE_RETRY=true
// on the workers process; when the flag is off, scheduled_jobs rows of
// job_type='privy_provision' accumulate without being claimed — safe,
// since the live pg_notify listener is the production consumer in the
// meantime.
//
// Failure contract (scheduler-side): the handler throws on genuine
// failure so the scheduler retries with its shared backoff (5 s base,
// 5 min cap, 5 attempts) and dead-letters on exhaustion with a Telegram
// alert. 'skipped' outcomes (flag off, already provisioned, wallet
// missing) return cleanly — the row is marked done, not retried.

import {
  handlePrivyProvision,
  type PrivyWalletProvider,
  type HandlerDeps as PrivyHandlerDeps,
} from './privy-provision.js';
import type { JobHandler } from './scheduler.js';

export interface PrivyProvisionHandlerOptions {
  /** Narrowed Privy SDK adapter. Pass null when the SDK is not wired
   *  (PRIVY_ENABLED=false / keys missing); the wrapped handler
   *  short-circuits with status='skipped', reason='flag_disabled'. */
  readonly privy: PrivyWalletProvider | null;
}

export function buildPrivyProvisionHandler(opts: PrivyProvisionHandlerOptions): JobHandler {
  return async (row, deps) => {
    const payload = row.payload as { user_id?: unknown };
    const userId = typeof payload?.user_id === 'string' ? payload.user_id : null;
    if (userId === null || userId.length === 0) {
      // Malformed payload is a bug in the enqueuing trigger, not a
      // transient fault — fail terminally so it dead-letters.
      throw new Error(`privy_provision: payload.user_id missing or not a string (row=${row.id})`);
    }

    const inner: PrivyHandlerDeps = {
      supabase: deps.supabase,
      privy: opts.privy,
      logger: deps.logger,
    };
    const result = await handlePrivyProvision(userId, inner);

    if (result.status === 'failed') {
      // retries_exhausted + any inner DB error bubble as throws — the
      // scheduler's shared backoff + dead-letter takes over. 'skipped'
      // (flag off, already provisioned, wallet shell missing) stays a
      // clean return so the row is marked done and never retried.
      throw new Error(`privy_provision: ${result.reason ?? 'unknown_failure'} (user=${userId})`);
    }
    // 'provisioned' + 'skipped' both leave the row done via normal return.
  };
}
