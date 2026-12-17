-- spam-a: a WhatsApp chat in the inbox's Spam view (src/lib/inbox/spam). Marking a chat never deletes or closes it.
--   conversations.spam_at          set: the chat is in Spam and out of the normal views, counts, alerts and bots
--   conversations.spam_reason      why: marked by a person, or the rule that moved it (a fixed code, never the text)
--   conversations.spam_cleared_at  a person chose "Not spam": the rules never move this chat again
-- 'ai' is allowed for the later AI check. All columns are nullable without a default (no table rewrite) and covered by
-- the table's grants and policies. Ignored while WHATSAPP_SPAM_PROTECTION_ENABLED is off.
-- The check is NOT VALID here and validated in 20270220600100.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS spam_at timestamptz,
  ADD COLUMN IF NOT EXISTS spam_reason text,
  ADD COLUMN IF NOT EXISTS spam_cleared_at timestamptz;
ALTER TABLE conversations ADD CONSTRAINT conversations_spam_reason_check
  CHECK (spam_reason IS NULL OR spam_reason IN ('manual','link','blocked_word','repeated','ai')) NOT VALID;

COMMIT;
