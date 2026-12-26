-- v2.3-d: a campaign's own backup rule (lib/fallback/rule.ts) and the most backup SMS it may send; NULL means no backup, as every campaign until now.
-- Nullable columns, no backfill, metadata only. The checks are NOT VALID here; 20270414100600 validates them without blocking writes.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270414100100_broadcasts_fallback.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts ADD COLUMN fallback_rule jsonb, ADD COLUMN fallback_max integer;
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_fallback_rule_check CHECK (fallback_rule IS NULL OR (jsonb_typeof(fallback_rule) = 'object' AND octet_length(fallback_rule::text) <= 20000)) NOT VALID;
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_fallback_max_check CHECK (fallback_max IS NULL OR fallback_max BETWEEN 1 AND 100000) NOT VALID;

COMMIT;
