// Guards on the Playwright globalSetup. The only thing that stops
// `service_role` from minting a session against a real Supabase is
// `assertLocalSupabaseUrl`; a regression here is a credential-scope
// violation, so every rejection path has its own test.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { NonLocalSupabaseError, assertLocalSupabaseUrl } from '../global-setup';

const SETUP_SRC = readFileSync(new URL('../global-setup.ts', import.meta.url), 'utf8');

describe('assertLocalSupabaseUrl — accepted hosts', () => {
  it('accepts http://127.0.0.1:54321 (default supabase CLI)', () => {
    const u = assertLocalSupabaseUrl('http://127.0.0.1:54321');
    expect(u.hostname).toBe('127.0.0.1');
  });

  it('accepts http://localhost:54321', () => {
    const u = assertLocalSupabaseUrl('http://localhost:54321');
    expect(u.hostname).toBe('localhost');
  });

  it('accepts https://127.0.0.1 — port/scheme are not the gate, hostname is', () => {
    const u = assertLocalSupabaseUrl('https://127.0.0.1');
    expect(u.hostname).toBe('127.0.0.1');
  });
});

describe('assertLocalSupabaseUrl — rejected hosts', () => {
  it('rejects a Supabase cloud URL', () => {
    expect(() => assertLocalSupabaseUrl('https://immzaaysjlftyijwdsrm.supabase.co')).toThrow(
      NonLocalSupabaseError,
    );
  });

  it('rejects any supabase.co hostname even with an explicit localhost-looking port', () => {
    expect(() => assertLocalSupabaseUrl('https://xxxx.supabase.co:54321')).toThrow(
      NonLocalSupabaseError,
    );
  });

  it('rejects LAN IPs — only 127.0.0.1 is loopback', () => {
    expect(() => assertLocalSupabaseUrl('http://10.0.0.5:54321')).toThrow(NonLocalSupabaseError);
    expect(() => assertLocalSupabaseUrl('http://192.168.1.1:54321')).toThrow(NonLocalSupabaseError);
    expect(() => assertLocalSupabaseUrl('http://[::1]:54321')).toThrow(NonLocalSupabaseError);
  });

  it('rejects hostnames that merely contain localhost', () => {
    expect(() => assertLocalSupabaseUrl('http://evil.localhost.example.com')).toThrow(
      NonLocalSupabaseError,
    );
    expect(() => assertLocalSupabaseUrl('http://localhost.example.com')).toThrow(
      NonLocalSupabaseError,
    );
  });

  it('rejects userinfo-smuggling: auth@127.0.0.1 is the AUTH part, host is prod', () => {
    // new URL('http://127.0.0.1@evil.com').hostname === 'evil.com'
    expect(() => assertLocalSupabaseUrl('http://127.0.0.1@evil.com')).toThrow(
      NonLocalSupabaseError,
    );
  });

  it('error carries the actual host — not the full URL — for log cleanliness', () => {
    try {
      assertLocalSupabaseUrl('https://xxxx.supabase.co');
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(NonLocalSupabaseError);
      expect((err as NonLocalSupabaseError).actualHost).toBe('xxxx.supabase.co');
    }
  });

  it('a malformed URL throws (TypeError from URL constructor — caller never gets past)', () => {
    expect(() => assertLocalSupabaseUrl('not-a-url')).toThrow();
  });
});

describe('source-pin: global-setup contract', () => {
  it('uses `new Set([localhost, 127.0.0.1])` — not a regex, not includes()', () => {
    expect(SETUP_SRC).toMatch(/new Set\(\['localhost', '127\.0\.0\.1'\]\)/);
  });

  it('defense-in-depth: refuses NODE_ENV=production', () => {
    expect(SETUP_SRC).toMatch(/NODE_ENV === 'production'/);
  });

  it('creates admin client with persistSession: false', () => {
    expect(SETUP_SRC).toMatch(/persistSession: false/);
    expect(SETUP_SRC).toMatch(/autoRefreshToken: false/);
  });

  it('writes storageState under e2e/.auth/ (gitignored)', () => {
    expect(SETUP_SRC).toMatch(/\.auth\/storageState\.json/);
  });

  it('calls assertLocalSupabaseUrl before the service_role client is constructed', () => {
    const assertIdx = SETUP_SRC.indexOf('assertLocalSupabaseUrl(supabaseUrl)');
    const clientIdx = SETUP_SRC.indexOf('createClient(supabaseUrl, serviceRoleKey');
    expect(assertIdx).toBeGreaterThan(-1);
    expect(clientIdx).toBeGreaterThan(-1);
    expect(assertIdx).toBeLessThan(clientIdx);
  });
});
