-- A04 (224), read only while INBOX_RULES_ENABLED is on: the kinds of Instagram messages without words that open no chat.
-- Empty (the default) = every message opens one, as before. Additive: a constant default, no table rewrite. Covered by the
-- table's grants and policies. The check is validated in 20270413211400.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413211200_inbox_quiet_messages, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE workspace_inbox_settings ADD COLUMN instagram_quiet_messages text[] NOT NULL DEFAULT '{}';
ALTER TABLE workspace_inbox_settings ADD CONSTRAINT workspace_inbox_settings_quiet_messages_check
  CHECK (instagram_quiet_messages <@ ARRAY['story_mention', 'story_emoji', 'shared_post']::text[]) NOT VALID;
COMMIT;
