-- v2.2-g: validates the key added NOT VALID in 20270318100100. The table is new, so there is next to nothing to check, and row
-- writes go on meanwhile.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270318100200_calendar_connections_member_fkey_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE calendar_connections VALIDATE CONSTRAINT calendar_connections_member_fkey;
COMMIT;
