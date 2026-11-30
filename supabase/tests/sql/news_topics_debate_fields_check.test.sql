-- Behavioral test: news_topics debate-field CHECK constraints
-- (migration 20261206000000).
-- Run: psql "$DB_URL" -v ON_ERROR_STOP=1 -f this-file
--
-- Verifies that the four CHECK constraints added by
-- 20261206000000_news_topics_debate_fields.sql:
--   1. Accept a row with all four columns NULL (legacy Drop).
--   2. Accept a row with a well-formed debate payload.
--   3. Reject a debate_question shorter than 10 chars.
--   4. Reject a debate_question longer than 100 chars.
--   5. Reject a debate_question that does not end in "?".
--   6. Reject a debate_question that contains "<" or ">".
--   7. Reject a debate_context shorter than 10 chars.
--   8. Reject a debate_context longer than 160 chars.
--   9. Reject a debate_for_short longer than 240 chars.
--  10. Reject a debate_against_short that contains "<" or ">".
--
-- Fixtures are inserted directly into public.news_topics; the test
-- does not go through drop_publish (whose Zod schema + prompt gate
-- are the three-layer front line). CHECK constraints are the last
-- line of defense — they must stop a direct psql insert that bypasses
-- the application layer.

begin;

-- 1. All-NULL legacy row accepted.
insert into public.news_topics (slug, headline, source_title, is_drop)
values ('check-test-legacy', 'legacy headline', 'legacy title', true);

-- 2. Well-formed debate row accepted.
insert into public.news_topics (
  slug, headline, source_title, is_drop,
  debate_question, debate_context, debate_for_short, debate_against_short
) values (
  'check-test-ok', 'ok headline', 'ok title', true,
  'Should Congress pass HR-1234?',
  'HR-1234 passed the Senate 52-48 on Tuesday; it heads to the House this week.',
  'Senate Democrats and Sen. Schumer argue the bill fixes core infrastructure gaps.',
  'Senate Republicans and Sen. McConnell oppose it as unfunded federal overreach.'
);

-- 3. Too-short question rejected.
do $$
begin
  begin
    insert into public.news_topics (slug, headline, source_title, is_drop, debate_question)
    values ('check-test-short-q', 'h', 's', true, 'Hi?');
    raise exception 'FAIL: accepted a 3-char debate_question';
  exception when check_violation then null;
  end;
end
$$;

-- 4. Over-cap question rejected.
do $$
begin
  begin
    insert into public.news_topics (slug, headline, source_title, is_drop, debate_question)
    values (
      'check-test-long-q', 'h', 's', true,
      'Should ' || repeat('the Senate pass this bill ', 5) || '?'
    );
    raise exception 'FAIL: accepted an over-100-char debate_question';
  exception when check_violation then null;
  end;
end
$$;

-- 5. Missing "?" terminator rejected.
do $$
begin
  begin
    insert into public.news_topics (slug, headline, source_title, is_drop, debate_question)
    values ('check-test-no-q', 'h', 's', true, 'Should Smith be confirmed');
    raise exception 'FAIL: accepted a debate_question without trailing ?';
  exception when check_violation then null;
  end;
end
$$;

-- 6. Angle brackets in debate_question rejected.
do $$
begin
  begin
    insert into public.news_topics (slug, headline, source_title, is_drop, debate_question)
    values ('check-test-angle-q', 'h', 's', true, 'Should <script>alert(1)</script>?');
    raise exception 'FAIL: accepted a debate_question with angle brackets';
  exception when check_violation then null;
  end;
end
$$;

-- 7. Too-short context rejected.
do $$
begin
  begin
    insert into public.news_topics (slug, headline, source_title, is_drop, debate_context)
    values ('check-test-short-ctx', 'h', 's', true, 'short');
    raise exception 'FAIL: accepted a <10 char debate_context';
  exception when check_violation then null;
  end;
end
$$;

-- 8. Over-cap context rejected.
do $$
begin
  begin
    insert into public.news_topics (slug, headline, source_title, is_drop, debate_context)
    values ('check-test-long-ctx', 'h', 's', true, repeat('x', 161));
    raise exception 'FAIL: accepted a >160 char debate_context';
  exception when check_violation then null;
  end;
end
$$;

-- 9. Over-cap for_short rejected.
do $$
begin
  begin
    insert into public.news_topics (slug, headline, source_title, is_drop, debate_for_short)
    values ('check-test-long-for', 'h', 's', true, repeat('x', 241));
    raise exception 'FAIL: accepted a >240 char debate_for_short';
  exception when check_violation then null;
  end;
end
$$;

-- 10. Angle brackets in against_short rejected.
do $$
begin
  begin
    insert into public.news_topics (slug, headline, source_title, is_drop, debate_against_short)
    values ('check-test-angle-against', 'h', 's', true, 'bad <b>html</b>');
    raise exception 'FAIL: accepted a debate_against_short with angle brackets';
  exception when check_violation then null;
  end;
end
$$;

rollback;
