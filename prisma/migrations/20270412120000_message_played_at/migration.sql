-- A02 (226, switch INBOX_WHATSAPP_EXTRAS_ENABLED, off by default). When the customer first played a voice message, from
-- WhatsApp's "played" status. Written only by src/lib/whatsapp/ingest.ts, never by a browser. The status columns never
-- hold "played": it counts as read there.
--
-- Additive: one nullable column without a default (no table rewrite, no scan). The table's forced RLS policies and
-- table-level grants already cover it.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE messages ADD COLUMN played_at TIMESTAMPTZ;
COMMIT;
