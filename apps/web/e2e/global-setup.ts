// Playwright global-setup: log a test user in via the local Supabase admin
// API and save the resulting browser storageState to e2e/.auth/, so each
// authenticated spec starts with a real session already minted.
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
// No app-route surface, no handler, no tRPC procedure. The admin call
// stays inside this file; its only output is a Playwright storageState
// JSON on disk, which the `smoke-authenticated` project consumes.
//
// # Flow
//
//   1. Create a Supabase admin client pointed at the local project.
//   2. Idempotently create the test user (`admin.createUser` with
//      `email_confirm: true`) — subsequent runs call createUser again
//      and swallow the "User already registered" error.
//   3. Generate a magic-link via `admin.generateLink({type:'magiclink'})`.
//   4. Launch a headless browser, visit the action_link, wait for the
//      callback redirect, then `context.storageState({ path })`.
//   5. Close the browser.
//
// Spec files that need authentication declare
// `use: { storageState: 'e2e/.auth/storageState.json' }` in their
// Playwright project. `.auth/` is gitignored.

import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium, type FullConfig } from '@playwright/test';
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
  readonly serviceRoleKey: string;
  readonly testEmail: string;
}

function readSetupEnv(): SetupEnv {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('global-setup refused: NODE_ENV=production');
  }
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const testEmail = process.env.PLAYWRIGHT_TEST_EMAIL;
  if (!supabaseUrl || supabaseUrl.length === 0) {
    throw new Error('global-setup: NEXT_PUBLIC_SUPABASE_URL is required');
  }
  if (!serviceRoleKey || serviceRoleKey.length === 0) {
    throw new Error('global-setup: SUPABASE_SERVICE_ROLE_KEY is required');
  }
  if (!testEmail || testEmail.length === 0) {
    throw new Error('global-setup: PLAYWRIGHT_TEST_EMAIL is required');
  }
  // Hard local check — the one that matters.
  assertLocalSupabaseUrl(supabaseUrl);
  return { supabaseUrl, serviceRoleKey, testEmail };
}

export default async function globalSetup(_config: FullConfig): Promise<void> {
  const { supabaseUrl, serviceRoleKey, testEmail } = readSetupEnv();

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Idempotent create. On re-runs the "already registered" error is
  // expected and benign; any other error is fatal.
  const create = await admin.auth.admin.createUser({
    email: testEmail,
    email_confirm: true,
  });
  if (create.error && !/already (been )?registered/i.test(create.error.message)) {
    throw new Error(`global-setup: createUser failed: ${create.error.message}`);
  }

  const linked = await admin.auth.admin.generateLink({
    type: 'magiclink',
    email: testEmail,
  });
  if (linked.error || !linked.data?.properties?.action_link) {
    throw new Error(
      `global-setup: generateLink failed: ${linked.error?.message ?? 'no action_link'}`,
    );
  }

  await mkdir(dirname(STORAGE_STATE_PATH), { recursive: true });

  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(linked.data.properties.action_link);
    // Supabase's /auth/v1/verify redirects to our /auth/callback, which
    // sets the session cookies then redirects to /onboard/* (new user)
    // or / (returning). Either way the callback happens before paint.
    await page.waitForURL((u) => !u.pathname.startsWith('/auth/'), {
      timeout: 15_000,
    });
    await context.storageState({ path: STORAGE_STATE_PATH });
  } finally {
    await browser.close();
  }
}
