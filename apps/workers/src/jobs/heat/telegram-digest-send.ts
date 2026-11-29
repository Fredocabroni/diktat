// telegram_digest_send — scheduler-spine worker that posts the day's
// drop_shadow_log row to the operator's Telegram chat as a review
// message with inline-keyboard buttons.
//
// Shadow-only. TELEGRAM_DIGEST_ENABLED=false by default. The operator
// picks a candidate via the inline keyboard; the long-poll loop
// (telegram-digest-poll.ts) writes the pick back through
// record_drop_shadow_operator_pick. This handler is the SEND side only.
//
// Message shape (plain text; parse_mode='HTML' for inline bold):
//
//   📊 <b>Shadow digest · 2026-10-19</b>
//
//   <b>Actual Drop:</b> <headline>
//
//   <b>Top 5 by heat_score:</b>
//   1. ⭐ <headline>  (12.3)
//   2. <headline>  (10.0)
//   …
//
//   <i>Pick one — this writes to drop_shadow_log.operator_pick.</i>
//
// Inline keyboard rows:
//   [⭐ #1] [2] [3] [4] [5]
//   [📰 Actual Drop]      (when real_drop_topic_id is non-null)
//   [⏭ Skip]
//
// Button callback_data shape (compact, under Telegram's 64-byte cap):
//   pick:v1:<drop_date>:<candidate_id>
//   drop:v1:<drop_date>:<news_topics_id>
//   skip:v1:<drop_date>
//
// Why not just use the alerter? The alerter is for terse ops alerts
// and has NO callback/inline-keyboard surface — it's a fire-and-forget
// text sink. This handler needs the full Bot API: inline keyboards +
// callback_query + answerCallbackQuery. So we build directly against
// api.telegram.org here, re-using the alerter's URL-building pattern
// (bot token in the URL, never logged).

import type { Database } from '@diktat/db';
import { scrubMessage } from '@diktat/shared/alerts';

import { loadEnv, type Env } from '../../env.js';
import type { JobHandler, ScheduledJobRow } from '../scheduler.js';
import { computeAgreementStats, type ReviewedShadowRow } from './refit.js';

type ScheduledJobsUpdate = Database['public']['Tables']['scheduled_jobs']['Update'];

const TELEGRAM_API_BASE = 'https://api.telegram.org';
const FETCH_TIMEOUT_MS = 10_000;

// Telegram's hard limit on callback_data is 64 bytes. The longest
// shape above is `pick:v1:YYYY-MM-DD:<uuid>` = 13 + 10 + 1 + 36 = 60 bytes.
// Still safe but worth keeping an eye on if the versioning changes.

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ShadowTopEntry {
  readonly candidate_id: string;
  readonly source_title: string;
  readonly source_url: string | null;
  readonly heat_score: number;
  readonly global_event_id?: string | null;
  readonly source_host?: string | null;
}

interface ShadowLogRow {
  readonly drop_date: string;
  readonly real_drop_topic_id: string | null;
  readonly shadow_top_5: ShadowTopEntry[];
}

/** Heuristic: a single alphanumeric blob of 6+ chars with both a
 *  letter and a digit and no whitespace is an opaque id, not a
 *  headline. Matches shapes like "C574290jvk8wo" that leak from
 *  humanizeUrlSlug when the source URL has no readable slug. */
export function looksLikeId(s: string): boolean {
  const t = s.trim();
  if (t.length < 6) return false;
  if (/\s/.test(t)) return false;
  if (!/^[A-Za-z0-9_-]+$/.test(t)) return false;
  return /[A-Za-z]/.test(t) && /\d/.test(t);
}

/** Prefer the stored source_host, else derive from source_url, else null. */
export function hostOf(entry: {
  readonly source_host?: string | null;
  readonly source_url: string | null;
}): string | null {
  if (entry.source_host) return entry.source_host;
  if (!entry.source_url) return null;
  try {
    return new URL(entry.source_url).hostname;
  } catch {
    return null;
  }
}

/** Pick the display title for a digest line.
 *   1. a non-id alternate found elsewhere in the cluster
 *   2. the entry's own source_title if it isn't id-shaped
 *   3. the source host as a last-resort label
 *  Never returns an opaque id. */
export function displayTitle(
  entry: { readonly source_title: string } & Parameters<typeof hostOf>[0],
  clusterAlternate: string | null,
): string {
  if (clusterAlternate && !looksLikeId(clusterAlternate)) return clusterAlternate;
  if (!looksLikeId(entry.source_title)) return entry.source_title;
  const h = hostOf(entry);
  return h ?? '(headline unavailable)';
}

interface InlineKeyboardButton {
  readonly text: string;
  readonly callback_data: string;
}

interface StampPayload {
  readonly emitted_at?: string;
  readonly outcome: 'ok' | 'disabled' | 'no_shadow_row' | 'degraded_db' | 'degraded_send';
  readonly drop_date?: string;
  readonly telegram_message_id?: number;
  readonly reason?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** HTML-escape text for Telegram parse_mode='HTML'. Only four chars
 *  need escaping per the Bot API docs: `<`, `>`, `&`, `"`. */
export function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Compact decimal: 2 fractional digits, no trailing zeros. */
function fmtScore(n: number): string {
  return (Math.round(n * 100) / 100).toFixed(2).replace(/\.?0+$/, '');
}

/** The ET date of the Drop that this digest reviews. The send
 *  cron fires at 01:15 UTC — 9:15 PM EDT / 8:15 PM EST — so the
 *  firing moment's America/New_York date is the ET date of
 *  tonight's 8 PM ET Drop. Must match the generator's digestDate()
 *  one-for-one; both use the same Intl API so DST transitions
 *  stay aligned. */
export function digestDate(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export interface YesterdayResults {
  readonly headline: string;
  readonly total: number;
  readonly agree: number;
  readonly disagree: number;
  readonly comments: number;
  readonly reports: number;
}

export function buildMessageText(
  dropDate: string,
  realDropHeadline: string | null,
  top5: ShadowTopEntry[],
  /** Optional agreement counter line. Shape: {x, n} where x is the
   *  number of reviewed-and-picked nights where heat #1 == operator
   *  pick and n is the total reviewed-and-picked nights. When
   *  provided and n > 0, appends "Heat agreed with you X of last N
   *  nights." as a one-line summary. When n === 0 the summary is
   *  omitted (nothing honest to say yet). */
  agreement?: { readonly x: number; readonly n: number },
  /** Optional map: candidate_id → a title pulled from another
   *  candidate in the same cluster, used when this entry's own
   *  source_title is id-shaped. Falls back to host when neither is
   *  readable. */
  clusterAlternates?: ReadonlyMap<string, string | null>,
  /** Optional "Yesterday's Drop" results block. When present, renders
   *  a one-line activity recap below the agreement counter so the
   *  operator sees the previous Drop's locked split + engagement
   *  before they pick tonight's candidate. */
  yesterday?: YesterdayResults,
  /** Pick-source of the previous Drop (stamped by drop_publish).
   *  Rendered as "Last Drop came from: X" when provided. */
  lastDropPickSource?: string | null,
): string {
  const lines: string[] = [];
  lines.push(
    `📊 <b>Digest · for tonight's Drop (publishes 8:00 PM ET · ${escapeHtml(dropDate)})</b>`,
  );
  lines.push('');
  if (realDropHeadline === null) {
    lines.push(`<b>Last Drop:</b> <i>no Drop in the last 24h</i>`);
  } else {
    lines.push(`<b>Last Drop:</b> ${escapeHtml(realDropHeadline)}`);
  }
  if (lastDropPickSource) {
    lines.push(`<i>Last Drop came from: ${escapeHtml(lastDropPickSource)}</i>`);
  }
  lines.push('');
  if (top5.length === 0) {
    lines.push(`<b>Top candidates by heat_score:</b> <i>none scored</i>`);
  } else {
    lines.push(`<b>Top ${top5.length} by heat_score:</b>`);
    top5.forEach((e, i) => {
      const star = i === 0 ? '⭐ ' : '';
      const alt = clusterAlternates?.get(e.candidate_id) ?? null;
      const title = displayTitle(e, alt);
      const host = hostOf(e);
      const hostSuffix = host ? ` · ${escapeHtml(host)}` : '';
      lines.push(`${i + 1}. ${star}${escapeHtml(title)}${hostSuffix}  (${fmtScore(e.heat_score)})`);
    });
  }
  lines.push('');
  if (agreement && agreement.n > 0) {
    lines.push(`<i>Heat agreed with you ${agreement.x} of last ${agreement.n} nights.</i>`);
    lines.push('');
  }
  if (yesterday) {
    const pctAgree =
      yesterday.total > 0 ? Math.round((yesterday.agree / yesterday.total) * 100) : 0;
    const pctDisagree = yesterday.total > 0 ? 100 - pctAgree : 0;
    lines.push(`🗳 <b>Yesterday's Drop:</b> ${escapeHtml(yesterday.headline)}`);
    lines.push(
      `   ${yesterday.total} votes · ${pctAgree}% agree / ${pctDisagree}% disagree` +
        ` · ${yesterday.comments} comments · ${yesterday.reports} reports`,
    );
    lines.push('');
  }
  lines.push(
    "<i>Pick one — writes to drop_shadow_log.operator_pick and drives tonight's Drop.</i>",
  );
  return lines.join('\n');
}

export function buildInlineKeyboard(
  dropDate: string,
  top5: ShadowTopEntry[],
  realDropTopicId: string | null,
): InlineKeyboardButton[][] {
  const rows: InlineKeyboardButton[][] = [];
  const topRow: InlineKeyboardButton[] = [];
  top5.forEach((e, i) => {
    const label = i === 0 ? '⭐ #1' : `${i + 1}`;
    topRow.push({ text: label, callback_data: `pick:v1:${dropDate}:${e.candidate_id}` });
  });
  if (topRow.length > 0) rows.push(topRow);
  if (realDropTopicId !== null) {
    rows.push([
      {
        text: '📰 Actual Drop',
        callback_data: `drop:v1:${dropDate}:${realDropTopicId}`,
      },
    ]);
  }
  rows.push([{ text: '⏭ Skip', callback_data: `skip:v1:${dropDate}` }]);
  return rows;
}

async function fetchJsonWithTimeout(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; message_id: number | null }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
  });
  try {
    const res = (await Promise.race([
      fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      timeout,
    ])) as Response;
    if (!res.ok) return { ok: false, status: res.status, message_id: null };
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      return { ok: false, status: res.status, message_id: null };
    }
    const message_id =
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { result?: { message_id?: unknown } }).result?.message_id === 'number'
        ? ((parsed as { result: { message_id: number } }).result.message_id as number)
        : null;
    return { ok: true, status: res.status, message_id };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function emittedAtFromRow(row: ScheduledJobRow): string | undefined {
  const v = row.payload.emitted_at;
  return typeof v === 'string' ? v : undefined;
}

async function stampPayload(
  deps: Parameters<JobHandler>[1],
  rowId: string,
  payload: StampPayload,
): Promise<void> {
  const update: ScheduledJobsUpdate = {
    payload: payload as unknown as ScheduledJobsUpdate['payload'],
  };
  const { error } = await deps.supabase.from('scheduled_jobs').update(update).eq('id', rowId);
  if (error) {
    deps.logger.debug({
      event: 'telegram_digest_send.stamp_payload_failed',
      message: scrubMessage(error.message),
    });
  }
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export function buildTelegramDigestSendHandler(opts?: {
  readonly now?: () => Date;
  readonly envProvider?: () => Env;
  readonly fetchImpl?: typeof globalThis.fetch;
}): JobHandler {
  const now = opts?.now ?? (() => new Date());
  const envProvider = opts?.envProvider ?? loadEnv;
  return async function telegramDigestSendHandler(row: ScheduledJobRow, deps): Promise<void> {
    const env = envProvider();
    const dropDate = digestDate(now());

    if (!env.TELEGRAM_DIGEST_ENABLED) {
      await stampPayload(deps, row.id, {
        emitted_at: emittedAtFromRow(row),
        outcome: 'disabled',
        drop_date: dropDate,
      });
      deps.logger.info({
        event: 'telegram_digest_send.disabled',
        jobId: row.id,
        drop_date: dropDate,
      });
      return;
    }

    // 1. Read the shadow log row for this day. The generator (cron
    //    0 6 * * *) writes it 5 minutes before this handler fires;
    //    if it's missing, the generator didn't run or failed — stamp
    //    no_shadow_row and bail out.
    const { data: logRow, error: logErr } = await deps.supabase
      .from('drop_shadow_log')
      .select('drop_date, real_drop_topic_id, shadow_top_5')
      .eq('drop_date', dropDate)
      .maybeSingle();
    if (logErr) {
      await stampPayload(deps, row.id, {
        emitted_at: emittedAtFromRow(row),
        outcome: 'degraded_db',
        drop_date: dropDate,
        reason: scrubMessage(logErr.message).slice(0, 256),
      });
      deps.logger.warn({
        event: 'telegram_digest_send.log_load_failed',
        message: scrubMessage(logErr.message),
      });
      return;
    }
    if (!logRow) {
      await stampPayload(deps, row.id, {
        emitted_at: emittedAtFromRow(row),
        outcome: 'no_shadow_row',
        drop_date: dropDate,
      });
      deps.logger.warn({
        event: 'telegram_digest_send.no_shadow_row',
        jobId: row.id,
        drop_date: dropDate,
      });
      return;
    }
    const shadow = logRow as unknown as ShadowLogRow;
    const rawTop5 = (shadow.shadow_top_5 as unknown) ?? [];
    const top5 = Array.isArray(rawTop5) ? (rawTop5 as ShadowTopEntry[]) : [];

    // 2. Resolve candidate headlines + the actual-Drop headline. The
    //    source_title in shadow_top_5 is already the candidate
    //    headline — no second lookup needed for them. For the actual
    //    Drop we read news_topics.headline.
    let realDropHeadline: string | null = null;
    if (shadow.real_drop_topic_id) {
      const { data: topicRow } = await deps.supabase
        .from('news_topics')
        .select('headline')
        .eq('id', shadow.real_drop_topic_id)
        .maybeSingle();
      realDropHeadline = topicRow?.headline ?? null;
    }

    // 2b. Pick-source of the previous Drop. Look up the most-recent
    //     drop_shadow_log row prior to today whose pick_source is set.
    //     Fail-soft: missing / error → omit the line.
    let lastDropPickSource: string | null = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: prevRow } = (await (deps.supabase as any)
      .from('drop_shadow_log')
      .select('pick_source')
      .lt('drop_date', dropDate)
      .not('pick_source', 'is', null)
      .order('drop_date', { ascending: false })
      .limit(1)
      .maybeSingle()) as {
      data: { pick_source: string | null } | null;
      error: { message: string } | null;
    };
    if (prevRow?.pick_source) lastDropPickSource = prevRow.pick_source;

    // 3. Pull the last 14 reviewed drop_shadow_log rows (operator
    //    has filled in operator_pick_candidate_id OR explicitly
    //    skipped by setting operator_picked_at with a null
    //    candidate). Compute the "heat agreed with you X of last N
    //    nights" counter here so the digest body can render the
    //    operator's historical agreement rate with heat. Fail soft —
    //    an error pulling history must NOT drop the digest; the
    //    agreement line is omitted and the main body still ships.
    //    (P4 PR heat refit tool, 2026-10-20.)
    const AGREEMENT_WINDOW_NIGHTS = 14;
    let agreement: { x: number; n: number } | undefined;
    const { data: historyRows, error: historyErr } = await deps.supabase
      .from('drop_shadow_log')
      .select('drop_date, operator_pick_candidate_id, operator_picked_at, shadow_top_5')
      .not('operator_picked_at', 'is', null)
      .lt('drop_date', dropDate)
      .order('drop_date', { ascending: false })
      .limit(AGREEMENT_WINDOW_NIGHTS);
    if (historyErr) {
      deps.logger.debug({
        event: 'telegram_digest_send.agreement_load_failed',
        message: scrubMessage(historyErr.message),
      });
    } else if (historyRows) {
      // Fail-soft completeness. The DB-error branch is already handled
      // above; this try/catch catches the OTHER failure mode — a
      // malformed shadow_top_5 on a historic row (null, non-array, or
      // missing fields) that would otherwise throw inside
      // computeAgreementStats and abort the entire digest send. The
      // writer of this column is the composer (service-role only), so
      // there is no untrusted-input path, but a stale historic row
      // from a prior schema should degrade gracefully — omit the
      // agreement line, log at debug, keep the main digest shipping.
      try {
        const reviewed = historyRows as unknown as ReadonlyArray<ReviewedShadowRow>;
        const stats = computeAgreementStats(reviewed);
        agreement = { x: stats.agreements, n: stats.picks };
      } catch (err) {
        deps.logger.debug({
          event: 'telegram_digest_send.agreement_compute_failed',
          message: scrubMessage(err instanceof Error ? err.message : String(err)),
        });
      }
    }

    // 3b. For any top-5 entry whose stored source_title is
    //     id-shaped (humanizeUrlSlug sometimes keeps a bare slug),
    //     look for a readable alternate title elsewhere in the same
    //     cluster. One batched query, fail-soft.
    let clusterAlternates: Map<string, string | null> | undefined;
    const needsAlternate = top5.filter(
      (e) => looksLikeId(e.source_title) && typeof e.global_event_id === 'string',
    );
    if (needsAlternate.length > 0) {
      const gids = Array.from(new Set(needsAlternate.map((e) => e.global_event_id!)));
      const { data: altRows, error: altErr } = await deps.supabase
        .from('news_topics_candidates')
        .select('global_event_id, source_title, source_host')
        .in('global_event_id', gids);
      if (altErr) {
        deps.logger.debug({
          event: 'telegram_digest_send.alternates_load_failed',
          message: scrubMessage(altErr.message),
        });
      } else {
        const bestByGid = new Map<string, string>();
        for (const r of altRows ?? []) {
          if (!r.global_event_id || !r.source_title) continue;
          if (looksLikeId(r.source_title)) continue;
          const prev = bestByGid.get(r.global_event_id);
          if (!prev || r.source_title.length > prev.length) {
            bestByGid.set(r.global_event_id, r.source_title);
          }
        }
        clusterAlternates = new Map();
        for (const e of needsAlternate) {
          clusterAlternates.set(e.candidate_id, bestByGid.get(e.global_event_id!) ?? null);
        }
      }
    }

    // 3c. Yesterday's Drop results. Reads the most recent published
    //     Drop before dropDate and its stance split + comment/report
    //     counts. Fail-soft — a lookup error omits the block but
    //     doesn't drop the digest.
    let yesterday: YesterdayResults | undefined;
    try {
      // dropDate is YYYY-MM-DD in ET. Convert to an upper bound of
      // the start of that ET day in UTC — anything with drop_at
      // strictly earlier than that moment is "yesterday's Drop" or
      // older. Picking the max drop_at under that bound gives us the
      // most recent prior Drop.
      const dropDateUpperBoundIso = new Date(`${dropDate}T05:00:00Z`).toISOString();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const yFrom = (deps.supabase as any)
        .from('news_topics')
        .select('id, headline, drop_at, published_at')
        .not('published_at', 'is', null)
        .eq('is_drop', true)
        .lt('drop_at', dropDateUpperBoundIso)
        .order('drop_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      const { data: yRow, error: yErr } = (await yFrom) as {
        data: { id: string; headline: string; drop_at: string } | null;
        error: { message?: string } | null;
      };
      if (!yErr && yRow) {
        const [splitRes, commentsRes, reportsRes] = await Promise.all([
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (deps.supabase as any).rpc('topic_stance_split', { p_topic_id: yRow.id }),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (deps.supabase as any)
            .from('comments')
            .select('id', { count: 'exact', head: true })
            .eq('topic_id', yRow.id)
            .is('deleted_at', null),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (deps.supabase as any)
            .from('reports')
            .select('id', { count: 'exact', head: true })
            .eq('ref_type', 'topic')
            .eq('ref_id', yRow.id),
        ]);
        const splitRows = (splitRes as { data: unknown }).data;
        const split = Array.isArray(splitRows) ? splitRows[0] : splitRows;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const s = split as any;
        yesterday = {
          headline: yRow.headline,
          total: Number(s?.total ?? 0) || 0,
          agree: Number(s?.agree_count ?? 0) || 0,
          disagree: Number(s?.disagree_count ?? 0) || 0,
          comments: (commentsRes as { count: number | null }).count ?? 0,
          reports: (reportsRes as { count: number | null }).count ?? 0,
        };
      }
    } catch (err) {
      deps.logger.debug({
        event: 'telegram_digest_send.yesterday_load_failed',
        message: scrubMessage(err instanceof Error ? err.message : String(err)),
      });
    }

    // 4. Build message + keyboard. The "📰 Actual Drop" button is
    //    always offered when real_drop_topic_id is present — the
    //    operator sees the headline in the message body and can
    //    decide whether it was already one of the top-5 picks.
    const text = buildMessageText(
      dropDate,
      realDropHeadline,
      top5,
      agreement,
      clusterAlternates,
      yesterday,
      lastDropPickSource,
    );
    const keyboard = buildInlineKeyboard(dropDate, top5, shadow.real_drop_topic_id);

    // 5. POST to Telegram. URL carries the bot token — never logged.
    const url = `${TELEGRAM_API_BASE}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
    const fetchImpl = opts?.fetchImpl ?? deps.fetch ?? globalThis.fetch;
    if (!fetchImpl) {
      throw new Error('telegram_digest_send: no fetch implementation available');
    }
    let send: Awaited<ReturnType<typeof fetchJsonWithTimeout>>;
    try {
      send = await fetchJsonWithTimeout(
        fetchImpl,
        url,
        {
          chat_id: env.TELEGRAM_CHAT_ID,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: { inline_keyboard: keyboard },
        },
        FETCH_TIMEOUT_MS,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'send_error';
      const reason = msg === 'timeout' ? 'timeout' : 'network';
      await stampPayload(deps, row.id, {
        emitted_at: emittedAtFromRow(row),
        outcome: 'degraded_send',
        drop_date: dropDate,
        reason,
      });
      deps.logger.warn({
        event: 'telegram_digest_send.network_failed',
        reason,
      });
      return;
    }
    if (!send.ok) {
      await stampPayload(deps, row.id, {
        emitted_at: emittedAtFromRow(row),
        outcome: 'degraded_send',
        drop_date: dropDate,
        reason: `status=${send.status}`,
      });
      deps.logger.warn({
        event: 'telegram_digest_send.http_failed',
        status: send.status,
      });
      return;
    }

    await stampPayload(deps, row.id, {
      emitted_at: emittedAtFromRow(row),
      outcome: 'ok',
      drop_date: dropDate,
      telegram_message_id: send.message_id ?? undefined,
    });
    deps.logger.info({
      event: 'telegram_digest_send.ok',
      jobId: row.id,
      drop_date: dropDate,
      telegram_message_id: send.message_id,
    });
  };
}

export const telegramDigestSendHandler: JobHandler = buildTelegramDigestSendHandler();
