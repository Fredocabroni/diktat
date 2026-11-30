-- Migration: news_topics_debate_fields
--
-- Four nullable text columns on public.news_topics that carry the
-- question-first Drop payload produced by drop_headline_rewrite:
--   - debate_question       (10-100 chars, ends '?', no angle brackets)
--   - debate_context         (10-160 chars, no angle brackets)
--   - debate_for_short       (1-240 chars,  no angle brackets)
--   - debate_against_short   (1-240 chars,  no angle brackets)
--
-- The caps match the Zod schema in apps/workers/src/jobs/drop-publish.ts
-- and the prompt's §12 / §13 / §14 shape clauses. The ≤20-word rule on
-- the two short sides lives at the app layer (prompt + worker retry/
-- truncate); the 240-char CHECK is the SQL safety floor
-- (20 words × ~12 chars). Three-layer defense: prompt → Zod on write →
-- CHECK at DB → nullable read-time narrow in apps/api/src/routers/feed.ts.
--
-- Full for/against text continues to live in news_topics.fact_explainer
-- (for_summary / against_summary); the two "short" columns here are the
-- card-visible paraphrases.
--
-- NULL on every column = legacy Drop (published before this migration,
-- or published after this migration when the question-gate rejects the
-- rewrite — in that case drop_publish walks to the next candidate and
-- never inserts the rejected one). No backfill.
--
-- Up: add 4 columns + 4 CHECK constraints + 4 column comments.
-- Down:
--   alter table public.news_topics
--     drop constraint if exists news_topics_debate_question_shape,
--     drop constraint if exists news_topics_debate_context_shape,
--     drop constraint if exists news_topics_debate_for_short_shape,
--     drop constraint if exists news_topics_debate_against_short_shape,
--     drop column if exists debate_question,
--     drop column if exists debate_context,
--     drop column if exists debate_for_short,
--     drop column if exists debate_against_short;

begin;

alter table public.news_topics
  add column if not exists debate_question text,
  add column if not exists debate_context text,
  add column if not exists debate_for_short text,
  add column if not exists debate_against_short text;

alter table public.news_topics
  add constraint news_topics_debate_question_shape
  check (
    debate_question is null or (
      char_length(debate_question) between 10 and 100
      and debate_question like '%?'
      and position('<' in debate_question) = 0
      and position('>' in debate_question) = 0
    )
  );

alter table public.news_topics
  add constraint news_topics_debate_context_shape
  check (
    debate_context is null or (
      char_length(debate_context) between 10 and 160
      and position('<' in debate_context) = 0
      and position('>' in debate_context) = 0
    )
  );

alter table public.news_topics
  add constraint news_topics_debate_for_short_shape
  check (
    debate_for_short is null or (
      char_length(debate_for_short) between 1 and 240
      and position('<' in debate_for_short) = 0
      and position('>' in debate_for_short) = 0
    )
  );

alter table public.news_topics
  add constraint news_topics_debate_against_short_shape
  check (
    debate_against_short is null or (
      char_length(debate_against_short) between 1 and 240
      and position('<' in debate_against_short) = 0
      and position('>' in debate_against_short) = 0
    )
  );

comment on column public.news_topics.debate_question is
  'Yes/no debate question produced by drop_headline_rewrite. '
  '10-100 chars, ends ''?'', no angle brackets. '
  'NULL on legacy Drops.';

comment on column public.news_topics.debate_context is
  'Neutral factual context (no advocacy) produced by '
  'drop_headline_rewrite. 10-160 chars, no angle brackets. '
  'NULL on legacy Drops.';

comment on column public.news_topics.debate_for_short is
  'Attributed paraphrase of the FOR side (names the real public '
  'holder of the position found in source text), ≤20 words. '
  '1-240 chars, no angle brackets, no fabricated quotation marks. '
  'NULL on legacy Drops.';

comment on column public.news_topics.debate_against_short is
  'Attributed paraphrase of the AGAINST side (names the real public '
  'holder of the position found in source text), ≤20 words. '
  '1-240 chars, no angle brackets, no fabricated quotation marks. '
  'NULL on legacy Drops.';

commit;
