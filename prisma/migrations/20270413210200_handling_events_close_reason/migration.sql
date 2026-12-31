-- A04 (229): the reason stays in the chat's history after a reopen. Written only by log_conversation_handling()
-- (20270413210300). Additive: nullable without a default (no table rewrite). Validated in 20270413210600.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413210200_handling_events_close_reason, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE conversation_handling_events ADD COLUMN close_reason_id uuid;
ALTER TABLE conversation_handling_events ADD CONSTRAINT conversation_handling_events_close_reason_fkey FOREIGN KEY (account_id, close_reason_id)
  REFERENCES conversation_close_reasons(account_id, id) NOT VALID;
COMMIT;
