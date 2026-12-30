-- Validates the check added NOT VALID in 20270410180000 (every row holds the default 3; reads and writes go on). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE commerce_settings VALIDATE CONSTRAINT commerce_settings_review_delay_check;
COMMIT;
