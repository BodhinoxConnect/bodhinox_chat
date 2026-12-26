-- ca1-b: a call's tokens go with the call, so the next post for an erased call is refused as token_invalid.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411210800_voice_call_tokens_call_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE voice_calls IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE voice_call_tokens ADD CONSTRAINT voice_call_tokens_call_fkey FOREIGN KEY (account_id, call_id)
  REFERENCES voice_calls(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270411210900
COMMIT;
