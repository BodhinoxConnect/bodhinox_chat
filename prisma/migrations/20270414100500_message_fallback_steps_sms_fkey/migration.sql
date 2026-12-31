-- v2.3-d: a step names the SMS that was sent for it, of the same workspace. When retention removes the SMS, the step stays. Alone in its file, as
-- 20270414100400.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270414100500_message_fallback_steps_sms_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE sms_messages IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE message_fallback_steps ADD CONSTRAINT message_fallback_steps_sms_fkey FOREIGN KEY (account_id, sms_message_id)
  REFERENCES sms_messages(account_id, id) ON DELETE SET NULL (sms_message_id) NOT VALID; -- validated in 20270414100600

COMMIT;
