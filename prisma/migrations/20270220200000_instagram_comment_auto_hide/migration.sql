-- igp-e: hiding comments automatically, per Instagram account (behind INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED).
--
-- instagram_accounts, all off by default; the app role reads them, only the worker writes them:
--   auto_hide_links     hide comments with a link.
--   auto_hide_words     hide comments with one of these words (at most 100, already normalised).
--   auto_hide_ai_spam   hide comments the AI comment replies call spam.
-- The table already forces RLS. The check is NOT VALID here and validated in 20270220200100. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_accounts
  ADD COLUMN auto_hide_links boolean NOT NULL DEFAULT false,
  ADD COLUMN auto_hide_words text[] NOT NULL DEFAULT '{}',
  ADD COLUMN auto_hide_ai_spam boolean NOT NULL DEFAULT false;
ALTER TABLE instagram_accounts ADD CONSTRAINT instagram_accounts_auto_hide_words_check
  CHECK (cardinality(auto_hide_words) <= 100 AND array_position(auto_hide_words, NULL) IS NULL
    AND char_length(array_to_string(auto_hide_words, '')) <= 4000) NOT VALID;
GRANT SELECT (auto_hide_links, auto_hide_words, auto_hide_ai_spam) ON instagram_accounts TO bodhinox_app;

COMMIT;
