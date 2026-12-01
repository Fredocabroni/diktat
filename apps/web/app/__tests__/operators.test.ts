import { afterEach, describe, expect, it } from 'vitest';

import { getOperatorIds, isOperator } from '../../lib/operators';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const NOT_A_UUID = 'not-a-uuid';
const DEFAULT_ID = '795d3031-bfe6-47e3-9a35-7e6440122522';

afterEach(() => {
  delete process.env.OPERATOR_USER_IDS;
});

describe('getOperatorIds', () => {
  it('returns the checked-in default when the env is unset', () => {
    expect([...getOperatorIds()]).toEqual([DEFAULT_ID]);
  });

  it('returns empty when the env is set to an empty string (explicit lockout)', () => {
    process.env.OPERATOR_USER_IDS = '';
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

  it('false for an arbitrary uuid when the env is unset (default is a different id)', () => {
    expect(isOperator(A)).toBe(false);
  });

  it('true for the default id when the env is unset', () => {
    expect(isOperator(DEFAULT_ID)).toBe(true);
  });
});
