-- A04 (249): when the customer last changed this message on WhatsApp or Instagram; content_text is then the new text, the old
-- one is not kept. Its microseconds hold Instagram's edit number. Written only by src/lib/inbox/message-edit.ts, never by a
-- browser. NULL = never edited.
-- Additive: one nullable column without a default (no table rewrite, no scan). The table's forced RLS policies and
-- table-level grants already cover it.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413225000_message_edited_by_customer, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE messages ADD COLUMN edited_by_customer_at TIMESTAMPTZ;
COMMIT;
