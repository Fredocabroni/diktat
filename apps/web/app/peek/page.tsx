// "Look around first" off-ramp — public, no session required.
// CLAUDE.md "Onboarding 'look around first' off-ramp" + ADDICTION_ARCHITECTURE
// §10 (autonomy): an un-signed-in visitor can see what today's Drop
// actually is before committing to a tribe. Also the single unauth'd
// user-facing page for an authed user who hits /peek before/after
// onboarding.
//
// Data path: public anon-callable SECURITY DEFINER RPC
// `get_public_peek_drop` (migration 20261212000000). Returns ONLY the
// question-first fields for today's Drop — no user data, no stance
// splits, no comments. If an auth cookie happens to be present, the
// call still works (grant also covers `authenticated`) and the server
// render is identical: one Drop, read-only, "sign in to vote" CTA.

import { redirect } from 'next/navigation';

import { PeekClient, type PublicPeekDrop } from './PeekClient';
import { getServerSupabaseClient } from '../../lib/supabase/server';

export const dynamic = 'force-dynamic';

export default async function PeekPage(): Promise<React.JSX.Element> {
  const supabase = await getServerSupabaseClient();

  // If the caller IS signed in AND fully onboarded, send them home —
  // /peek is for the pre-onboarding preview, not a permanent off-ramp.
  // We do NOT redirect on just being signed in: a signed-in user who
  // hasn't finished age-verification or tribe pick can still see the
  // peek (same posture as pre-migration).
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (user) {
    const { data, error } = await supabase.rpc('get_user_self');
    if (!error) {
      const profile = (data?.[0] ?? null) as { onboarded_at: string | null } | null;
      if (profile?.onboarded_at) redirect('/');
    }
    // A failed get_user_self for a signed-in user is recoverable — we
    // fall through to the public render. Nothing on this page needs
    // user state.
  }

  // One retry on transient RPC error. An error after the retry falls
  // through with `drop = null` and the empty-state render.
  let result = await supabase.rpc('get_public_peek_drop');
  if (result.error) {
    result = await supabase.rpc('get_public_peek_drop');
  }
  const drop = result.error ? null : ((result.data?.[0] ?? null) as PublicPeekDrop | null);

  return <PeekClient drop={drop} isSignedIn={Boolean(user)} />;
}
