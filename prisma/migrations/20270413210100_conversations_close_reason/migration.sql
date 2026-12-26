-- A04 (229): the reason the chat was closed with. Set only by the server while it closes the chat; the trigger function in
-- 20270413210300 clears it on reopen. Additive: nullable without a default (no table rewrite), covered by the table's grants
-- and policies. The key has nothing to check yet; validated in 20270413210500.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413210100_conversations_close_reason, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE conversations ADD COLUMN close_reason_id uuid;
ALTER TABLE conversations ADD CONSTRAINT conversations_close_reason_fkey FOREIGN KEY (account_id, close_reason_id)
  REFERENCES conversation_close_reasons(account_id, id) NOT VALID;
COMMIT;
