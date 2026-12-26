-- S7c: the first text a new contact ever wrote, for the segment rule "first message contains". Looking it up in messages
-- would sort every chat of every contact for each count. Written only by the inbound pipeline (lib/whatsapp/ingest.ts), never
-- shown or returned; it goes with the contact, and with the message when the customer deletes that (message-revoke.ts).
-- No back-fill: older contacts simply do not match.
-- Additive. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411170002_contacts_first_message.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE contacts ADD COLUMN first_message_text text;
-- NOT VALID, so the busiest table is not scanned under this lock; the next migration validates it.
ALTER TABLE contacts ADD CONSTRAINT contacts_first_message_text_check
  CHECK (first_message_text IS NULL OR char_length(first_message_text) <= 1000) NOT VALID;
COMMIT;
