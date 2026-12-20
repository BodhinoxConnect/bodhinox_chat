-- v1.4-m: recipient status 'held' (kept back until a version of an A/B campaign wins). The list is every status allowed
-- since 20261207030000 plus the new one. Validated in 20270223100110. The count trigger ignores 'held', like 'pending'.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_recipients DROP CONSTRAINT broadcast_recipients_status_check; -- additive-exception: re-added below with 'held'; widens the allowed set only
ALTER TABLE broadcast_recipients ADD CONSTRAINT broadcast_recipients_status_check
  CHECK (status IN ('pending', 'sent', 'delivered', 'read', 'replied', 'failed', 'cancelled', 'held')) NOT VALID;

COMMIT;
