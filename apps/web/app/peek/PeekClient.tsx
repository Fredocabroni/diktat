// Public /peek render. Receives the anon-safe RPC payload from the
// server page and renders a read-only, question-first view of today's
// Drop. A plain "sign in to vote" link stands in for the stance grid.
// Nothing here calls trpc, hits Supabase, or depends on a session.

'use client';

import Link from 'next/link';

export interface PublicPeekDrop {
  readonly id: string;
  readonly drop_at: string | null;
  readonly debate_question: string | null;
  readonly debate_context: string | null;
  readonly debate_for_short: string | null;
  readonly debate_against_short: string | null;
  readonly primary_source_url: string | null;
  readonly additional_sources: unknown;
}

interface PeekClientProps {
  readonly drop: PublicPeekDrop | null;
  readonly isSignedIn: boolean;
}

export function PeekClient({ drop, isSignedIn }: PeekClientProps): React.JSX.Element {
  const voteHref = isSignedIn ? '/' : '/login';
  const voteLabel = isSignedIn ? 'back home to vote' : 'sign in to vote';

  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col gap-6 px-4 py-6">
      <header>
        <h1 className="font-display text-2xl font-bold text-text-primary">a peek inside.</h1>
        <p className="mt-2 text-sm text-text-secondary">one Drop a day. this is today&rsquo;s.</p>
      </header>

      {drop && drop.debate_question ? (
        <article
          data-testid="peek-drop"
          className="flex flex-col gap-5 rounded-2xl border border-ink-300 bg-surface-card p-5"
        >
          <h2 className="font-display text-xl font-semibold leading-snug text-text-primary">
            {drop.debate_question}
          </h2>

          {drop.debate_context ? (
            <p className="text-sm text-text-secondary">{drop.debate_context}</p>
          ) : null}

          <div className="flex flex-col gap-3">
            {drop.debate_for_short ? (
              <div className="rounded-xl border border-ink-300 p-3">
                <div className="text-xs font-semibold uppercase tracking-wide text-text-tertiary">
                  for
                </div>
                <p className="mt-1 text-sm text-text-primary">{drop.debate_for_short}</p>
              </div>
            ) : null}
            {drop.debate_against_short ? (
              <div className="rounded-xl border border-ink-300 p-3">
                <div className="text-xs font-semibold uppercase tracking-wide text-text-tertiary">
                  against
                </div>
                <p className="mt-1 text-sm text-text-primary">{drop.debate_against_short}</p>
              </div>
            ) : null}
          </div>

          <Sources primary={drop.primary_source_url} additional={drop.additional_sources} />
        </article>
      ) : (
        <div className="rounded-2xl border border-ink-300 bg-surface-card p-6 text-center text-text-secondary">
          no Drop to show yet.
        </div>
      )}

      <Link
        href={voteHref}
        data-component="PeekClient.VoteCta"
        className="rounded-full bg-brand-accent px-4 py-3 text-center text-sm font-semibold text-brand-accent-fg"
      >
        {voteLabel}
      </Link>
    </main>
  );
}

function Sources({
  primary,
  additional,
}: {
  readonly primary: string | null;
  readonly additional: unknown;
}): React.JSX.Element | null {
  const urls = collectSourceUrls(primary, additional);
  if (urls.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <div className="text-xs font-semibold uppercase tracking-wide text-text-tertiary">
        sources
      </div>
      <ul className="flex flex-col gap-1 text-sm">
        {urls.map((url) => (
          <li key={url}>
            <a
              href={url}
              target="_blank"
              rel="noreferrer noopener"
              className="text-text-secondary underline underline-offset-2"
            >
              {hostOf(url)}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

// Keep only https:// sources — the write-side validation in
// drop-publish enforces the same, but a read-time clamp means a
// direct psql insert of `javascript:` or `data:` never renders as a
// link. Caps the list at 5 so a pathological `additional_sources`
// payload can't blow the layout.
function collectSourceUrls(primary: string | null, additional: unknown): string[] {
  const out: string[] = [];
  const add = (u: unknown): void => {
    if (typeof u !== 'string') return;
    if (!u.startsWith('https://')) return;
    if (out.includes(u)) return;
    out.push(u);
  };
  add(primary);
  if (Array.isArray(additional)) {
    for (const item of additional) {
      if (typeof item === 'string') add(item);
      else if (item && typeof item === 'object' && 'url' in item) {
        add((item as { url: unknown }).url);
      }
    }
  }
  return out.slice(0, 5);
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}
