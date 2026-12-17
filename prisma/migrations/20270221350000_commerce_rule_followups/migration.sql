-- v1.4-c: reminders 2 and 3 for abandoned checkouts of a connected store (behind COMMERCE_FOLLOWUPS_ENABLED).
--
-- commerce_event_rules.followups: NULL = the one message as before, else 1 or 2 steps
--   [{ template_name, template_language, delay_minutes, variable_map }]; entry 0 is step 2. Written by admins only (the
--   table's own write policy and grants); the server checks each step.
-- Additive: a nullable column (no rewrite); the check is validated in 20270221350100_commerce_followups_validate.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270221350000_commerce_rule_followups.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE commerce_event_rules ADD COLUMN followups jsonb;
ALTER TABLE commerce_event_rules ADD CONSTRAINT commerce_event_rules_followups_check CHECK (
  CASE WHEN followups IS NULL THEN true
    WHEN jsonb_typeof(followups) <> 'array' THEN false
    ELSE jsonb_array_length(followups) BETWEEN 1 AND 2 AND pg_column_size(followups) <= 8192 END) NOT VALID;

COMMIT;
