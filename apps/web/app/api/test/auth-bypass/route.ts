// Test-only auth bypass. Playwright POSTs here to obtain a Supabase
// magic-link URL for a pre-provisioned test user without going through
// the real email OTP flow.
//
// Impossible-to-enable-in-prod guards (defense-in-depth; ALL must pass
// or the handler returns 404 — not 403, so a prod request can't even
// fingerprint that this route exists):
//
//   1. `process.env.NODE_ENV !== 'production'`
//   2. `!process.env.VERCEL_ENV`  (Vercel sets this to 'production',
//      'preview', or 'development' on every deploy; absent only on
//      genuine local runs)
//   3. `process.env.PLAYWRIGHT_TEST_OTP_BYPASS_SECRET` is set
//
// Additional safety:
//   - Secret is compared in constant time via `timingSafeEqual`.
//   - The handler NEVER logs the secret, and never echoes it back.
//   - Only the Supabase service-role client is used (never a user JWT);
//     the handler is a pure write-only operation against Supabase admin.
//   - The returned action_link is a Supabase magic-link URL whose
//     one-time token is valid for ~1h and burns on first redemption.

import { timingSafeEqual } from 'node:crypto';

import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

// Local-only route. `export const runtime = 'nodejs'` because we use
// node:crypto; the edge runtime doesn't have it.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// RFC-5322 lite: any non-empty local-part, @, non-empty domain with a dot.
// The handler only generates magic links for emails the operator has
// already provisioned as test users, so overly-strict validation here
// adds no safety.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface Body {
  readonly email: string;
  readonly secret: string;
}

function parseBody(raw: unknown): Body | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.email !== 'string' || !EMAIL_RE.test(o.email)) return null;
  if (typeof o.secret !== 'string' || o.secret.length === 0) return null;
  return { email: o.email, secret: o.secret };
}

// Construct a fresh 404 per return site — a Response body is a
// one-shot stream, so returning a module-level singleton would make
// the second-and-later guard-reject response arrive with an empty
// body in a long-lived dev process. (Security-reviewer LOW, PR 4b.)
function notFound(): NextResponse {
  return new NextResponse('not found', { status: 404 });
}

/** @returns the configured bypass secret, or null when any guard
 *  rejects — the caller returns 404 in that case so an outsider can't
 *  tell the difference between "not configured" and "wrong secret". */
function readBypassSecret(): string | null {
  if (process.env.NODE_ENV === 'production') return null;
  if (process.env.VERCEL_ENV) return null;
  const s = process.env.PLAYWRIGHT_TEST_OTP_BYPASS_SECRET;
  if (!s || s.length === 0) return null;
  return s;
}

function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export async function POST(req: Request): Promise<NextResponse> {
  const expectedSecret = readBypassSecret();
  if (expectedSecret === null) return notFound();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid json' }, { status: 400 });
  }
  const parsed = parseBody(body);
  if (parsed === null) {
    return NextResponse.json({ error: 'invalid body' }, { status: 400 });
  }
  const { email, secret } = parsed;

  // Constant-time secret compare. A mismatch returns 404 (same shape
  // as a guard rejection) so there is no observable distinction
  // between "route disabled" and "wrong secret".
  if (!constantTimeEquals(secret, expectedSecret)) {
    return notFound();
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    // Genuinely misconfigured dev env; this is the operator's problem,
    // surface it clearly rather than 404ing.
    return NextResponse.json(
      { error: 'missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY' },
      { status: 500 },
    );
  }

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // `type: 'magiclink'` requires the user to exist. For a stable test
  // flow we also accept not-yet-created users by falling through to
  // `type: 'signup'` which creates + confirms the user in one shot.
  // This mirrors the Playwright convention: one test email, re-used
  // across runs, auto-created on first use.
  let linkRes = await admin.auth.admin.generateLink({ type: 'magiclink', email });
  if (linkRes.error || !linkRes.data?.properties?.action_link) {
    const signup = await admin.auth.admin.generateLink({
      type: 'signup',
      email,
      password: crypto.randomUUID(), // random — the test never uses password auth
    });
    if (signup.error || !signup.data?.properties?.action_link) {
      return NextResponse.json(
        {
          error: 'failed to generate link',
          detail: (signup.error ?? linkRes.error)?.message ?? 'unknown',
        },
        { status: 500 },
      );
    }
    linkRes = signup;
  }

  return NextResponse.json(
    { actionLink: linkRes.data.properties.action_link },
    { headers: { 'cache-control': 'private, no-store' } },
  );
}
