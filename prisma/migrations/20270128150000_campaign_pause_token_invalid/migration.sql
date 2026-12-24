-- Batch 4 (Tech Provider, clean exit): a campaign paused because Meta refused its number's access
-- token (code 190 / HTTP 401 on a send or in the health sync) carries pause_reason 'token_invalid',
-- shown on the campaign. Superset of 20270128120000_safe_sending's check, added NOT VALID so no
-- table scan happens under the ACCESS EXCLUSIVE lock; 20270128150100 validates it with a lighter lock.
-- Additive.
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts DROP CONSTRAINT broadcasts_pause_reason_check; -- additive-exception: replaced at once below by a superset check (adds token_invalid)
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_pause_reason_check
  CHECK (pause_reason IS NULL OR pause_reason IN ('spam_limit', 'payment_issue', 'template_unavailable', 'token_invalid')) NOT VALID;
