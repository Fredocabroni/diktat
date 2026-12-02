// Guards + behavior for the test-only auth bypass handler.
//
// Security contract (restated here so a future edit that breaks any
// of these fails the suite, not production):
//   - NODE_ENV='production' → 404
//   - VERCEL_ENV set (any value) → 404
//   - PLAYWRIGHT_TEST_OTP_BYPASS_SECRET unset → 404
//   - secret mismatch → 404 (same status as route disabled; no
//     observable distinction so an attacker can't detect the route)
//   - secret compare is constant-time (node:crypto.timingSafeEqual)
//
// Tests here call the handler directly and read the response — no
// Supabase network calls; the generateLink path is mocked.

import { readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROUTE_SRC = readFileSync(new URL('../route.ts', import.meta.url), 'utf8');

const ORIGINAL_ENV = { ...process.env };

function setEnv(patch: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function makeRequest(body: unknown): Request {
  return new Request('http://127.0.0.1:3000/api/test/auth-bypass', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function loadHandler(): Promise<
  (req: Request) => Promise<{ status: number; body?: unknown }>
> {
  // vi.resetModules() in the beforeEach above ensures each import
  // re-evaluates the route with the current process.env.
  const mod = (await import('../route.js')) as { POST: (req: Request) => Promise<Response> };
  return async (req: Request) => {
    const res = await mod.POST(req);
    let body: unknown;
    try {
      body = await res.clone().json();
    } catch {
      body = await res.clone().text();
    }
    return { status: res.status, body };
  };
}

describe('source-pin: auth-bypass guards', () => {
  it('ships all three impossible-to-enable-in-prod guards', () => {
    expect(ROUTE_SRC).toMatch(/NODE_ENV === 'production'/);
    expect(ROUTE_SRC).toMatch(/VERCEL_ENV/);
    expect(ROUTE_SRC).toMatch(/PLAYWRIGHT_TEST_OTP_BYPASS_SECRET/);
  });

  it('uses node:crypto timingSafeEqual (not === or a loop)', () => {
    expect(ROUTE_SRC).toMatch(/timingSafeEqual/);
    // No bare `secret === expectedSecret` string comparison
    expect(ROUTE_SRC).not.toMatch(/secret === expectedSecret/);
  });

  it('returns 404 on guard rejection (not 403, not 401)', () => {
    expect(ROUTE_SRC).toMatch(/new NextResponse\('not found', \{ status: 404 \}\)/);
  });

  it('runs on the nodejs runtime (edge has no node:crypto)', () => {
    expect(ROUTE_SRC).toMatch(/runtime = 'nodejs'/);
  });

  it('never persists the Supabase admin session (persistSession: false)', () => {
    expect(ROUTE_SRC).toMatch(/persistSession: false/);
  });
});

describe('behavior: guard rejections return 404', () => {
  beforeEach(() => {
    vi.resetModules();
    setEnv({
      NODE_ENV: 'development',
      VERCEL_ENV: undefined,
      PLAYWRIGHT_TEST_OTP_BYPASS_SECRET: 'abc123',
      NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
      SUPABASE_SERVICE_ROLE_KEY: 'svc',
    });
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.resetModules();
  });

  it('NODE_ENV=production → 404', async () => {
    setEnv({ NODE_ENV: 'production' });
    const handler = await loadHandler();
    const res = await handler(makeRequest({ email: 'a@b.co', secret: 'abc123' }));
    expect(res.status).toBe(404);
  });

  it('VERCEL_ENV=preview → 404', async () => {
    setEnv({ VERCEL_ENV: 'preview' });
    const handler = await loadHandler();
    const res = await handler(makeRequest({ email: 'a@b.co', secret: 'abc123' }));
    expect(res.status).toBe(404);
  });

  it('VERCEL_ENV=development → 404 (any truthy value, not just production)', async () => {
    setEnv({ VERCEL_ENV: 'development' });
    const handler = await loadHandler();
    const res = await handler(makeRequest({ email: 'a@b.co', secret: 'abc123' }));
    expect(res.status).toBe(404);
  });

  it('secret env unset → 404', async () => {
    setEnv({ PLAYWRIGHT_TEST_OTP_BYPASS_SECRET: undefined });
    const handler = await loadHandler();
    const res = await handler(makeRequest({ email: 'a@b.co', secret: 'abc123' }));
    expect(res.status).toBe(404);
  });

  it('wrong secret → 404 (same status as disabled; no distinction)', async () => {
    const handler = await loadHandler();
    const res = await handler(makeRequest({ email: 'a@b.co', secret: 'WRONG' }));
    expect(res.status).toBe(404);
  });
});

describe('behavior: valid request shape', () => {
  beforeEach(() => {
    vi.resetModules();
    setEnv({
      NODE_ENV: 'development',
      VERCEL_ENV: undefined,
      PLAYWRIGHT_TEST_OTP_BYPASS_SECRET: 'abc123',
    });
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.resetModules();
  });

  it('invalid email → 400 (guards passed, body shape wrong)', async () => {
    setEnv({ NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_ROLE_KEY: 's' });
    const handler = await loadHandler();
    const res = await handler(makeRequest({ email: 'not-an-email', secret: 'abc123' }));
    expect(res.status).toBe(400);
  });

  it('missing supabase env → 500 (operator-fixable misconfig, not 404)', async () => {
    setEnv({ NEXT_PUBLIC_SUPABASE_URL: undefined, SUPABASE_SERVICE_ROLE_KEY: undefined });
    const handler = await loadHandler();
    const res = await handler(makeRequest({ email: 'a@b.co', secret: 'abc123' }));
    expect(res.status).toBe(500);
  });
});
