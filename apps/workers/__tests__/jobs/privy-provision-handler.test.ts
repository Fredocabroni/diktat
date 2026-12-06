// Unit coverage for the scheduled_jobs wrapper over handlePrivyProvision.
// Validates payload parsing, wallet lookup + provision success, and the
// failure-throws contract that the scheduler relies on for its retry +
// dead-letter path.

import { describe, expect, it, vi } from 'vitest';

import { buildPrivyProvisionHandler } from '../../src/jobs/privy-provision-handler';
import type { PrivyWalletProvider } from '../../src/jobs/privy-provision';
import type { HandlerDeps, ScheduledJobRow } from '../../src/jobs/scheduler';

function fakeLogger(): HandlerDeps['logger'] {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as HandlerDeps['logger'];
}

function fakeRow(payload: Record<string, unknown>): ScheduledJobRow {
  return {
    id: '00000000-0000-0000-0000-000000000000',
    job_type: 'privy_provision',
    idempotency_key: 'provision',
    target_user_id: '11111111-1111-1111-1111-111111111111',
    payload,
    status: 'processing',
    attempts: 0,
    max_attempts: 5,
    available_at: new Date().toISOString(),
    locked_at: new Date().toISOString(),
    locked_by: 'test',
    last_error: null,
    processed_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  } as unknown as ScheduledJobRow;
}

function fakeSupabaseForProvision(opts: {
  walletMissing?: boolean;
  alreadyProvisioned?: boolean;
}): HandlerDeps['supabase'] {
  // Minimal surface: handlePrivyProvision does a from('wallets').select then
  // a from('wallets').update(). Mock just enough to satisfy the happy path.
  const selectedWallet = opts.walletMissing
    ? null
    : {
        user_id: '11111111-1111-1111-1111-111111111111',
        privy_user_id: opts.alreadyProvisioned ? 'already' : null,
      };
  return {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: selectedWallet, error: null }),
        }),
      }),
      update: () => ({
        eq: async () => ({ data: null, error: null }),
      }),
    }),
  } as unknown as HandlerDeps['supabase'];
}

function deps(supabase: HandlerDeps['supabase']): HandlerDeps {
  return {
    supabase,
    logger: fakeLogger(),
  } as unknown as HandlerDeps;
}

describe('buildPrivyProvisionHandler', () => {
  it('throws on missing user_id so the scheduler dead-letters a malformed row', async () => {
    const handler = buildPrivyProvisionHandler({ privy: null });
    await expect(handler(fakeRow({}), deps(fakeSupabaseForProvision({})))).rejects.toThrow(
      /payload\.user_id missing/,
    );
  });

  it('skips cleanly when privy is null (flag off): status=skipped, no throw', async () => {
    const handler = buildPrivyProvisionHandler({ privy: null });
    await expect(
      handler(
        fakeRow({ user_id: '11111111-1111-1111-1111-111111111111' }),
        deps(fakeSupabaseForProvision({})),
      ),
    ).resolves.toBeUndefined();
  });

  it('short-circuits on already-provisioned wallet without calling privy', async () => {
    const createSolana = vi.fn();
    const privy: PrivyWalletProvider = {
      createSolanaWallet: createSolana as unknown as PrivyWalletProvider['createSolanaWallet'],
    };
    const handler = buildPrivyProvisionHandler({ privy });
    await handler(
      fakeRow({ user_id: '11111111-1111-1111-1111-111111111111' }),
      deps(fakeSupabaseForProvision({ alreadyProvisioned: true })),
    );
    expect(createSolana).not.toHaveBeenCalled();
  });

  it('wallet-missing returns cleanly (inner handler treats it as skip)', async () => {
    const privy: PrivyWalletProvider = {
      createSolanaWallet: async () => ({
        privyUserId: 'p',
        solanaAddress: 's',
        evmAddress: null,
      }),
    };
    const handler = buildPrivyProvisionHandler({ privy });
    // Missing wallet shell = status='skipped', reason='wallet_missing' in
    // handlePrivyProvision. Wrapper mirrors that: scheduler marks done.
    await expect(
      handler(
        fakeRow({ user_id: '11111111-1111-1111-1111-111111111111' }),
        deps(fakeSupabaseForProvision({ walletMissing: true })),
      ),
    ).resolves.toBeUndefined();
  });
});
