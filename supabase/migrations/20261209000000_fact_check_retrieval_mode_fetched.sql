-- Migration: fact_check_retrieval_mode_fetched
--
-- Up:
--   Extend the retrieval_mode CHECK on public.fact_check_verdicts from
--     ('none','perplexity')
--   to
--     ('none','perplexity','fetched')
--
--   'fetched' marks a verdict where the orchestrator fetched the cited
--   primary source's readable text (title + description from the news-
--   outlets allowlist, via @diktat/workers/drop-source-text-fetch) and
--   injected that text into the verifier's user prompt — grounding the
--   call on the actual source, independent of whether the underlying
--   provider ran its own retrieval (Perplexity Sonar) or not (Sonnet
--   from memory).
--
--   Addresses the CLAUDE.md pre-launch "Deferred / Known issues" item:
--   "The verifier does not read the cited source." The source-grounded
--   path is gated on the existing FACT_CHECK_ENABLED env flag that
--   already controls fact-check enqueue in apps/workers/src/jobs/drop-
--   publish.ts, so this schema change is forward-compatible and
--   dormant until that flag flips.
--
-- Down:
--   alter table public.fact_check_verdicts
--     drop constraint fact_check_verdicts_retrieval_mode_check;
--   alter table public.fact_check_verdicts
--     add constraint fact_check_verdicts_retrieval_mode_check
--     check (retrieval_mode in ('none','perplexity'));
--
--   (Pre-reverse: no verdict row with retrieval_mode='fetched' should
--   exist. With FACT_CHECK_ENABLED=false in prod, that invariant holds
--   by construction.)
--
-- Timestamp: 20261209000000 — strictly after prod max (20261206000000)
-- and after both in-flight migrations (20261207000000 signup-territories,
-- 20261208000000 comments-steelman). Disjoint from both.

begin;

alter table public.fact_check_verdicts
  drop constraint fact_check_verdicts_retrieval_mode_check;

alter table public.fact_check_verdicts
  add constraint fact_check_verdicts_retrieval_mode_check
  check (retrieval_mode in ('none','perplexity','fetched'));

commit;
