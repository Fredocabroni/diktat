// Server-only operator allowlist.
//
// OPERATOR_USER_IDS is a comma-separated list of user uuids (public.users.id)
// that may reach /admin/reports. When unset, falls back to DEFAULT_OPERATOR_IDS
// so the admin surface stays reachable without Vercel env wiring. An env set
// to empty string still yields an empty allowlist (explicit lockout). UUID
// validation is strict so a typo does not match.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const DEFAULT_OPERATOR_IDS: readonly string[] = ['795d3031-bfe6-47e3-9a35-7e6440122522'];

export function getOperatorIds(): ReadonlySet<string> {
  const raw = process.env.OPERATOR_USER_IDS;
  const source = raw === undefined ? DEFAULT_OPERATOR_IDS.join(',') : raw;
  const ids = new Set<string>();
  for (const part of source.split(',')) {
    const id = part.trim().toLowerCase();
    if (UUID_RE.test(id)) ids.add(id);
  }
  return ids;
}

export function isOperator(userId: string | null | undefined): boolean {
  if (!userId) return false;
  return getOperatorIds().has(userId.toLowerCase());
}
