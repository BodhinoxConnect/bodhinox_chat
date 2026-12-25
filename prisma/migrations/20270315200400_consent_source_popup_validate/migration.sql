-- v2.2-f: checks the existing rows against the constraint from 20270315200300 (reads only; writes go on meanwhile).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270315200400_consent_source_popup_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE contact_consent_events VALIDATE CONSTRAINT contact_consent_events_source_check;
COMMIT;
