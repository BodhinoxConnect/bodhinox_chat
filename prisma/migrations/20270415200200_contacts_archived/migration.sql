-- A07 (152): when a contact was archived, and by which member (no foreign key: the id stays when the member leaves). Both empty until
-- somebody archives a contact (behind CONTACT_ARCHIVE_ENABLED). Additive: no default, check or scan, so the lock on contacts is short.
-- The table's row policies already cover them; the browser writes them only through /api/contacts/[id]/archive and /api/contacts/bulk
-- (src/lib/contacts/archive.ts).
-- Rollback: unset the switch; the columns can stay. If this fails (lock timeout), nothing is applied:
-- prisma migrate resolve --rolled-back 20270415200200_contacts_archived, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE contacts ADD COLUMN archived_at timestamptz, ADD COLUMN archived_by uuid;
COMMIT;
