// Server-only operator allowlist.
//
// Two sources are OR'd together:
//   (1) public.operators via the SECURITY DEFINER is_operator() RPC —
//       the source of truth for prod operator identity (migration
//       20261210000000_operators).
//   (2) OPERATOR_USER_IDS env — a comma-separated list of user uuids
//       kept as an extra allow so the admin surface stays reachable
//       during the window where the DB table is empty or during a
//       temporary rotation. The env value is matched case-insensitively
//       against auth.uid().
//
// UUID validation on the env side is strict so a typo does not match.
// The DB check runs on the request-scoped Supabase client so it is
// evaluated under the caller's JWT and auth.uid().

// A thin shape around the Supabase client — just the single rpc()
// method the gate needs. Lets any variant of SupabaseClient (typed or
// untyped Database generic) flow in without a cast at the call site.
// rpc() returns a thenable builder, not a bare Promise; awaiting it
// yields the usual { data, error } envelope.
type HasRpc = {
  rpc: (fn: 'is_operator') => PromiseLike<{ data: unknown; error: unknown }>;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function getOperatorIds(): ReadonlySet<string> {
  const raw = process.env.OPERATOR_USER_IDS ?? '';
  const ids = new Set<string>();
  for (const part of raw.split(',')) {
    const id = part.trim().toLowerCase();
    if (UUID_RE.test(id)) ids.add(id);
  }
  return ids;
}

export function isOperatorByEnv(userId: string | null | undefined): boolean {
  if (!userId) return false;
  return getOperatorIds().has(userId.toLowerCase());
}

// Legacy name kept for any call site that only wants the env check
// (none in this tree today). Prefer isOperatorAllowed() below.
export const isOperator = isOperatorByEnv;

export async function isOperatorAllowed(
  supabase: HasRpc,
  userId: string | null | undefined,
): Promise<boolean> {
  if (!userId) return false;
  if (isOperatorByEnv(userId)) return true;
  const { data, error } = await supabase.rpc('is_operator');
  if (error) {
    // Fail-closed, but surface the RPC error so a prod lockout
    // (DB unreachable, migration not applied, etc.) is diagnosable
    // without a redeploy. Deliberately omits the user id — the gate
    // runs on every admin page hit and the id is PII we don't need
    // in log aggregation to debug the DB path.
    console.error(
      JSON.stringify({
        event: 'operators.is_operator_rpc_failed',
        message:
          typeof error === 'object' && error !== null && 'message' in error
            ? String((error as { message: unknown }).message)
            : 'unknown',
      }),
    );
    return false;
  }
  return data === true;
}
