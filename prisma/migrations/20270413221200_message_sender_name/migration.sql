-- A03 (235): the member's name the customer saw above a WhatsApp text message; content_text stays without it. Written only
-- by src/lib/whatsapp/send-message.ts, never by a browser. NULL = sent without a name.
-- Additive: one nullable column without a default (no table rewrite, no scan). The table's forced RLS policies and
-- table-level grants already cover it.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413221200_message_sender_name, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE messages ADD COLUMN sender_name text;
COMMIT;
