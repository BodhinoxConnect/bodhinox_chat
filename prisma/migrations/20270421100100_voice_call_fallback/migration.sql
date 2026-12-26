-- ca3-b: what a caller got when the AI could not answer: the message, or a try to forward the call. Null: nothing. The worker writes it;
-- the grants of the table already fit. The check is validated in 20270421100400.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421100100_voice_call_fallback.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE voice_calls
  ADD COLUMN fallback text,
  ADD CONSTRAINT voice_calls_fallback_check CHECK (fallback IN ('message', 'forward')) NOT VALID;
COMMIT;
