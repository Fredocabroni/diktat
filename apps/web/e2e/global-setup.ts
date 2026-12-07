// Playwright global-setup: mint a session for the test user via the
// local Supabase admin API, write the resulting @supabase/ssr auth
// cookies into a Playwright browser context, and save storageState.
// Each authenticated spec starts with a real session already in place.
//
// # Hard invariant: LOCAL SUPABASE ONLY
//
// This file is the only place in the repo that uses `service_role` to
// mint a session without going through the real email-OTP flow. It is
// therefore the only place that could — if misconfigured — generate a
// session for a non-test user on a real Supabase project. Four defensive
// gates, all of which MUST pass:
//
//   1. `NEXT_PUBLIC_SUPABASE_URL` parses as a URL AND its hostname is
//      exactly `localhost` or `127.0.0.1`. Any other hostname (including
//      `supabase.co`, `*.supabase.co`, or IP addresses on the LAN) hard-
//      throws before any network call.
//   2. `SUPABASE_SERVICE_ROLE_KEY` is present. (Validated as a shape
//      check; the key itself is trust-anchored by invariant 1 — a key
//      that reaches prod Supabase is useless without a prod URL.)
//   3. `PLAYWRIGHT_TEST_EMAIL` is set. Keeps the test user explicit.
//   4. `process.env.NODE_ENV !== 'production'`. Defense-in-depth: a
//      `NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321` on a prod box
//      would otherwise still trigger setup — the four gates compound.
//
// # Flow
//
//   1. Create a service_role admin client pointed at the local project.
//   2. Idempotently create the test user (`admin.createUser` with
//      `email_confirm: true`).
//   3. `admin.generateLink({type:'magiclink'})` → `hashed_token`.
//   4. Build a @supabase/ssr server client whose cookie adapter writes
//      into an in-memory jar, then call `verifyOtp({ token_hash, type:
//      'magiclink' })`. @supabase/ssr owns the cookie-name + chunking
//      shape the production app expects; we read whatever it set.
//   5. Launch a headless browser, feed the jar to `context.addCookies`
//      scoped to the PLAYWRIGHT_BASE_URL host, save storageState.
//
// We never navigate the browser through `/auth/callback`: that path
// relies on PKCE state in client-held cookies that headless Chromium
// drops across the admin-generated link's cross-host redirect. Writing
// the ssr cookies directly removes that moving part.
//
// Spec files that need authentication declare
// `use: { storageState: 'e2e/.auth/storageState.json' }` in their
// Playwright project. `.auth/` is gitignored.

import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium, type FullConfig } from '@playwright/test';
import { createServerClient } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';

/** Where Playwright writes the authenticated storage state. Specs read
 *  this same path via `storageState:` in their project config. */
export const STORAGE_STATE_PATH = fileURLToPath(
  new URL('.auth/storageState.json', import.meta.url),
);

/** Hostname allowlist. Anything NOT in this set is refused. No regex
 *  (no `.includes('localhost')` style fuzzing) — exact match only. */
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1']);

export class NonLocalSupabaseError extends Error {
  constructor(readonly actualHost: string) {
    super(
      `global-setup refused: NEXT_PUBLIC_SUPABASE_URL must point at localhost or 127.0.0.1, got "${actualHost}". This setup mints sessions via service_role and MUST NEVER run against a remote Supabase project.`,
    );
    this.name = 'NonLocalSupabaseError';
  }
}

/** Pure validator: throws `NonLocalSupabaseError` on anything that isn't
 *  a local URL. Exported so unit tests can exercise every rejection
 *  path without touching a real Supabase. */
export function assertLocalSupabaseUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (!LOCAL_HOSTS.has(parsed.hostname)) {
    throw new NonLocalSupabaseError(parsed.hostname);
  }
  return parsed;
}

interface SetupEnv {
  readonly supabaseUrl: string;
  readonly supabaseAnonKey: string;
  readonly serviceRoleKey: string;
  readonly testEmail: string;
  readonly baseUrl: string;
}

function readSetupEnv(): SetupEnv {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('global-setup refused: NODE_ENV=production');
  }
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const testEmail = process.env.PLAYWRIGHT_TEST_EMAIL;
  const baseUrl = process.env.PLAYWRIGHT_BASE_URL ?? 'http://127.0.0.1:3000';
  if (!supabaseUrl || supabaseUrl.length === 0) {
    throw new Error('global-setup: NEXT_PUBLIC_SUPABASE_URL is required');
  }
  if (!supabaseAnonKey || supabaseAnonKey.length === 0) {
    throw new Error('global-setup: NEXT_PUBLIC_SUPABASE_ANON_KEY is required');
  }
  if (!serviceRoleKey || serviceRoleKey.length === 0) {
    throw new Error('global-setup: SUPABASE_SERVICE_ROLE_KEY is required');
  }
  if (!testEmail || testEmail.length === 0) {
    throw new Error('global-setup: PLAYWRIGHT_TEST_EMAIL is required');
  }
  // Hard local check — the one that matters.
  assertLocalSupabaseUrl(supabaseUrl);
  // Base URL must also be local; writing a session cookie to any other
  // host is a scope violation even if Supabase itself is local.
  const baseHost = new URL(baseUrl).hostname;
  if (!LOCAL_HOSTS.has(baseHost)) {
    throw new NonLocalSupabaseError(baseHost);
  }
  return { supabaseUrl, supabaseAnonKey, serviceRoleKey, testEmail, baseUrl };
}

interface CookieRecord {
  readonly value: string;
  readonly options?: {
    readonly maxAge?: number;
    readonly path?: string;
    readonly httpOnly?: boolean;
    readonly secure?: boolean;
    readonly sameSite?: 'Lax' | 'Strict' | 'None' | 'lax' | 'strict' | 'none' | boolean;
  };
}

/** Normalize the `sameSite` the ssr adapter may emit (string, lowercase,
 *  or boolean) to Playwright's TitleCase union. `@supabase/ssr` defaults
 *  to `'lax'`. */
function normalizeSameSite(
  v: CookieRecord['options'] extends infer O
    ? O extends { sameSite?: infer S }
      ? S
      : never
    : never,
): 'Lax' | 'Strict' | 'None' {
  if (v === true || v === 'strict' || v === 'Strict') return 'Strict';
  if (v === 'none' || v === 'None') return 'None';
  return 'Lax';
}

export default async function globalSetup(_config: FullConfig): Promise<void> {
  const { supabaseUrl, supabaseAnonKey, serviceRoleKey, testEmail, baseUrl } = readSetupEnv();

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Idempotent create. On re-runs the user already exists; swallow by
  // error code (`email_exists`, or legacy HTTP 422 from the admin API)
  // rather than by message wording — supabase-js has shipped multiple
  // phrasings over the years (`already registered`, `already been
  // registered`, `A user with this email address has already been
  // registered`) and matching on text turns version bumps into CI red.
  const create = await admin.auth.admin.createUser({
    email: testEmail,
    email_confirm: true,
  });
  if (create.error) {
    const err = create.error as { code?: string; status?: number; message: string };
    const alreadyExists =
      err.code === 'email_exists' || err.status === 422 || /already/i.test(err.message);
    if (!alreadyExists) {
      throw new Error(`global-setup: createUser failed: ${err.message}`);
    }
  }

  // generateLink gives us `hashed_token` — the server-side one-shot
  // credential that verifyOtp consumes. No browser-visible OTP flow.
  const linked = await admin.auth.admin.generateLink({
    type: 'magiclink',
    email: testEmail,
  });
  if (linked.error || !linked.data?.properties?.hashed_token) {
    throw new Error(
      `global-setup: generateLink failed: ${linked.error?.message ?? 'no hashed_token'}`,
    );
  }

  // In-memory cookie jar. @supabase/ssr owns the cookie-name +
  // base64/chunking shape; we just plumb its setAll output through.
  const jar = new Map<string, CookieRecord>();
  const ssr = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll: () => [...jar.entries()].map(([name, { value }]) => ({ name, value })),
      setAll: (items) => {
        for (const { name, value, options } of items) {
          if (!value) {
            jar.delete(name);
          } else {
            jar.set(name, { value, options });
          }
        }
      },
    },
  });

  const verified = await ssr.auth.verifyOtp({
    type: 'magiclink',
    token_hash: linked.data.properties.hashed_token,
  });
  if (verified.error || !verified.data.session) {
    throw new Error(`global-setup: verifyOtp failed: ${verified.error?.message ?? 'no session'}`);
  }

  if (jar.size === 0) {
    throw new Error(
      'global-setup: verifyOtp succeeded but no cookies were written — ssr adapter contract changed?',
    );
  }

  await mkdir(dirname(STORAGE_STATE_PATH), { recursive: true });

  const baseHost = new URL(baseUrl).hostname;
  // Flow options through from the ssr adapter so storageState mirrors
  // the production cookie shape (@supabase/ssr sets httpOnly:true by
  // default — overriding it would make the test browser diverge from
  // prod in ways that are silent until a client-side `document.cookie`
  // read drifts across environments).
  const playwrightCookies = [...jar.entries()].map(([name, { value, options }]) => ({
    name,
    value,
    domain: baseHost,
    path: options?.path ?? '/',
    httpOnly: options?.httpOnly ?? true,
    secure: options?.secure ?? false,
    sameSite: normalizeSameSite(options?.sameSite),
    expires:
      options?.maxAge && options.maxAge > 0 ? Math.floor(Date.now() / 1000) + options.maxAge : -1,
  }));

  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    await context.addCookies(playwrightCookies);
    await context.storageState({ path: STORAGE_STATE_PATH });
  } finally {
    await browser.close();
  }
}
