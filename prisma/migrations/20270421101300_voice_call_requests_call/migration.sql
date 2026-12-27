-- ca3-c: a deleted call leaves its request, without the call. What that means for one that was calling: 20270421101000.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421101300_voice_call_requests_call.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete locks them.
LOCK TABLE voice_calls IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE voice_call_requests ADD CONSTRAINT voice_call_requests_call_fkey FOREIGN KEY (account_id, call_id)
  REFERENCES voice_calls(account_id, id) ON DELETE SET NULL (call_id) NOT VALID; -- validated in 20270421101500
COMMIT;
