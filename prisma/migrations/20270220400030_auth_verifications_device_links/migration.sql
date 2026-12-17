-- v1.4-p: two more link purposes, device_approve (10 minutes) and device_block (24 hours). Validated in
-- 20270220400100.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE auth_verifications DROP CONSTRAINT auth_verifications_purpose_check; -- additive-exception: re-added below with every earlier value
ALTER TABLE auth_verifications ADD CONSTRAINT auth_verifications_purpose_check
  CHECK (purpose IN ('verify','reset','change_email','device_approve','device_block')) NOT VALID;

COMMIT;
