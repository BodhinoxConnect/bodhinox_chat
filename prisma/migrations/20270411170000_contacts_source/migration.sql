-- S7b: where a contact came from, typed by a member or sent by the phone app. Free text, up to 60 characters. No back-fill.
-- Additive. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411170000_contacts_source.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE contacts ADD COLUMN source text;
-- NOT VALID, so the busiest table is not scanned under this lock; the next migration validates it.
ALTER TABLE contacts ADD CONSTRAINT contacts_source_check CHECK (source IS NULL OR char_length(source) <= 60) NOT VALID;
COMMIT;
