-- v2.3-d: the backup rule of a store-event rule (lib/fallback/rule.ts); NULL means no backup, as every rule until now.
-- Nullable column, no backfill, metadata only. The check is NOT VALID here; 20270414100600 validates it.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270414100200_commerce_rules_fallback.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE commerce_event_rules ADD COLUMN fallback_rule jsonb;
ALTER TABLE commerce_event_rules ADD CONSTRAINT commerce_event_rules_fallback_rule_check CHECK (fallback_rule IS NULL OR (jsonb_typeof(fallback_rule) = 'object' AND octet_length(fallback_rule::text) <= 20000)) NOT VALID;

COMMIT;
