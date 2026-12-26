-- A01 feature 225 (clear messages, delete chat): the outbound messages a clear or delete removed keep counting toward the
-- plan's monthly messages (usage_counters metric 'removed_outbound_messages', per IST month). Existing rows are not read
-- here; the check is validated in the next migration.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE usage_counters DROP CONSTRAINT usage_counters_metric_check; -- additive-exception: replaced below by a superset
ALTER TABLE usage_counters ADD CONSTRAINT usage_counters_metric_check
  CHECK (metric IN ('ai_messages','monthly_active_contacts','storage_bytes','ai_tokens','ai_credit_quarters','removed_outbound_messages')) NOT VALID;
COMMIT;
