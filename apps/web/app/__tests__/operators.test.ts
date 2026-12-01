import { afterEach, describe, expect, it } from 'vitest';

import { getOperatorIds, isOperator, isOperatorAllowed } from '../../lib/operators';

type RpcStub = { ok?: boolean; error?: boolean };
function stubClient({ ok, error }: RpcStub) {
  return {
    rpc: (_fn: 'is_operator') =>
      Promise.resolve(
        error ? { data: null, error: { message: 'x' } } : { data: !!ok, error: null },
      ),
  };
}

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const NOT_A_UUID = 'not-a-uuid';

afterEach(() => {
  delete process.env.OPERATOR_USER_IDS;
});

describe('getOperatorIds', () => {
  it('returns empty when the env is unset', () => {
    expect(getOperatorIds().size).toBe(0);
  });

  it('parses a single uuid', () => {
    process.env.OPERATOR_USER_IDS = A;
    expect([...getOperatorIds()]).toEqual([A]);
  });

  it('parses a comma-separated list, trims whitespace, lowercases', () => {
    process.env.OPERATOR_USER_IDS = ` ${A.toUpperCase()} , ${B} `;
    const ids = getOperatorIds();
    expect(ids.has(A)).toBe(true);
    expect(ids.has(B)).toBe(true);
    expect(ids.size).toBe(2);
  });

  it('drops malformed entries', () => {
    process.env.OPERATOR_USER_IDS = `${A},${NOT_A_UUID},,`;
    const ids = getOperatorIds();
    expect([...ids]).toEqual([A]);
  });
});

describe('isOperator', () => {
  it('false for null/undefined/empty', () => {
    process.env.OPERATOR_USER_IDS = A;
    expect(isOperator(null)).toBe(false);
    expect(isOperator(undefined)).toBe(false);
    expect(isOperator('')).toBe(false);
  });

  it('true for a listed id, case-insensitive', () => {
    process.env.OPERATOR_USER_IDS = A;
    expect(isOperator(A)).toBe(true);
    expect(isOperator(A.toUpperCase())).toBe(true);
  });

  it('false for an unlisted id', () => {
    process.env.OPERATOR_USER_IDS = A;
    expect(isOperator(B)).toBe(false);
  });

  it('false when the env is unset', () => {
    expect(isOperator(A)).toBe(false);
  });
});

describe('isOperatorAllowed', () => {
  it('false for null/undefined/empty — never hits the rpc', async () => {
    let called = false;
    const client = {
      rpc: (_fn: 'is_operator') => {
        called = true;
        return Promise.resolve({ data: true, error: null });
      },
    };
    expect(await isOperatorAllowed(client, null)).toBe(false);
    expect(await isOperatorAllowed(client, undefined)).toBe(false);
    expect(await isOperatorAllowed(client, '')).toBe(false);
    expect(called).toBe(false);
  });

  it('true via env — short-circuits the rpc', async () => {
    process.env.OPERATOR_USER_IDS = A;
    let called = false;
    const client = {
      rpc: (_fn: 'is_operator') => {
        called = true;
        return Promise.resolve({ data: false, error: null });
      },
    };
    expect(await isOperatorAllowed(client, A)).toBe(true);
    expect(called).toBe(false);
  });

  it('true via rpc when env is unset', async () => {
    expect(await isOperatorAllowed(stubClient({ ok: true }), A)).toBe(true);
  });

  it('false when env misses and rpc returns false', async () => {
    expect(await isOperatorAllowed(stubClient({ ok: false }), A)).toBe(false);
  });

  it('false (fail-closed) when the rpc errors', async () => {
    expect(await isOperatorAllowed(stubClient({ error: true }), A)).toBe(false);
  });
});
