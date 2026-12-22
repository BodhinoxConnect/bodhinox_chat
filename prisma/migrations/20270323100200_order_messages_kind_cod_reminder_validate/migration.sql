-- v3.1-f: checks the existing rows against the constraint from 20270323100100 (reads only; writes go on meanwhile).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270323100200_order_messages_kind_cod_reminder_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE order_messages VALIDATE CONSTRAINT order_messages_kind_check;
COMMIT;
