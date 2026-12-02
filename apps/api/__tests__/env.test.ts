import { describe, expect, it } from 'vitest';

import { loadEnv } from '../src/env.js';

const base: NodeJS.ProcessEnv = {
  SUPABASE_URL: 'https://x.supabase.co',
  SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_ROLE_KEY: 'svc',
  SUPABASE_JWT_SECRET: 'jwt',
  UPSTASH_REDIS_REST_URL: 'https://u.upstash.io',
  UPSTASH_REDIS_REST_TOKEN: 't',
};

describe('api loadEnv — empty-string == unset', () => {
  it('a blank TELEGRAM_CHAT_ID is treated as unset, not a regex failure', () => {
    // Without the coercion, TELEGRAM_CHAT_ID='' fails the numeric/@channel regex
    // → boot crash. Coerced to undefined → optional → undefined.
    const env = loadEnv({ ...base, TELEGRAM_CHAT_ID: '', TELEGRAM_BOT_TOKEN: '' });
    expect(env.TELEGRAM_CHAT_ID).toBeUndefined();
    expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
  });

  it('NODE_ENV="" falls back to the default', () => {
    expect(loadEnv({ ...base, NODE_ENV: '' }).NODE_ENV).toBe('development');
  });

  it('a genuinely-required var that is blank still errors', () => {
    expect(() => loadEnv({ ...base, SUPABASE_URL: '' })).toThrow(/SUPABASE_URL/);
  });

  it('a valid TELEGRAM_CHAT_ID is still honored', () => {
    expect(loadEnv({ ...base, TELEGRAM_CHAT_ID: '-1001234567890' }).TELEGRAM_CHAT_ID).toBe(
      '-1001234567890',
    );
  });
});

describe('api loadEnv — _DEV suffix fallback for local dev', () => {
  // The repo's .env.local carries values under _DEV / _PROD suffixes so
  // one file holds both environments. For local dev, map the _DEV name
  // onto the unsuffixed name the loader expects. Prod never falls back.
  it('loads SUPABASE_URL_DEV into SUPABASE_URL when NODE_ENV=development', () => {
    const env = loadEnv({
      SUPABASE_URL_DEV: 'http://127.0.0.1:54321',
      SUPABASE_ANON_KEY_DEV: 'anon',
      SUPABASE_SERVICE_ROLE_KEY_DEV: 'svc',
      SUPABASE_JWT_SECRET_DEV: 'jwt',
      UPSTASH_REDIS_REST_URL_DEV: 'https://u.upstash.io',
      UPSTASH_REDIS_REST_TOKEN_DEV: 't',
      NODE_ENV: 'development',
    });
    expect(env.SUPABASE_URL).toBe('http://127.0.0.1:54321');
    expect(env.SUPABASE_JWT_SECRET).toBe('jwt');
    expect(env.UPSTASH_REDIS_REST_URL).toBe('https://u.upstash.io');
  });

  it('unsuffixed name wins over _DEV when both are set', () => {
    const env = loadEnv({
      ...base,
      SUPABASE_URL_DEV: 'http://wrong.example',
    });
    expect(env.SUPABASE_URL).toBe('https://x.supabase.co');
  });

  it('empty _DEV is ignored (treated as unset) — does not clobber unsuffixed', () => {
    const env = loadEnv({ ...base, SUPABASE_URL_DEV: '' });
    expect(env.SUPABASE_URL).toBe('https://x.supabase.co');
  });

  it('NODE_ENV=production disables the _DEV fallback (prod must set unsuffixed)', () => {
    expect(() =>
      loadEnv({
        SUPABASE_URL_DEV: 'http://127.0.0.1:54321',
        SUPABASE_ANON_KEY_DEV: 'anon',
        SUPABASE_SERVICE_ROLE_KEY_DEV: 'svc',
        SUPABASE_JWT_SECRET_DEV: 'jwt',
        UPSTASH_REDIS_REST_URL_DEV: 'https://u.upstash.io',
        UPSTASH_REDIS_REST_TOKEN_DEV: 't',
        NODE_ENV: 'production',
      }),
    ).toThrow(/SUPABASE_URL/);
  });

  it('NODE_ENV=test honors the _DEV fallback (test env is dev-shaped)', () => {
    const env = loadEnv({
      SUPABASE_URL_DEV: 'http://127.0.0.1:54321',
      SUPABASE_ANON_KEY_DEV: 'anon',
      SUPABASE_SERVICE_ROLE_KEY_DEV: 'svc',
      SUPABASE_JWT_SECRET_DEV: 'jwt',
      UPSTASH_REDIS_REST_URL_DEV: 'https://u.upstash.io',
      UPSTASH_REDIS_REST_TOKEN_DEV: 't',
      NODE_ENV: 'test',
    });
    expect(env.SUPABASE_URL).toBe('http://127.0.0.1:54321');
  });
});
