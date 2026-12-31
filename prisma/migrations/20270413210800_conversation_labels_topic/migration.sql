-- A04 (198, switch INBOX_RULES_ENABLED, off by default): a label can be a topic, and a chat has at most one topic (the trigger
-- in 20270413210900 holds that). Set by admins (src/lib/inbox/labels.ts). Additive: a constant default, no table rewrite.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413210800_conversation_labels_topic, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE conversation_labels ADD COLUMN is_topic boolean NOT NULL DEFAULT false;
GRANT UPDATE (is_topic) ON conversation_labels TO bodhinox_app;
COMMIT;
