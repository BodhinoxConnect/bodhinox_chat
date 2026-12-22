-- ie-e: what one campaign recipient was counted at (paise, list price) when it was handed to the send step.
-- NULL = not counted yet; 0 = counted, but its country has no price. Written once per row, so a retry, a resumed pass
-- or "Retry failed" never counts the same person twice. Nullable, no default: metadata only. The check is NOT VALID here
-- (no scan of this large table under the lock) and validated in 20270314400250. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_recipients
  ADD COLUMN cost_claimed_minor numeric(14,4),
  ADD CONSTRAINT broadcast_recipients_cost_claimed_minor_check CHECK (cost_claimed_minor IS NULL OR cost_claimed_minor >= 0) NOT VALID;

COMMIT;
