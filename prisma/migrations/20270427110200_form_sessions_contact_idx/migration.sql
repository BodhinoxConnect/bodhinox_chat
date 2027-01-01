-- Backlog 180: whether one contact completed a form (the segment condition "WhatsApp form"), and a faster delete or merge of a contact.
-- A single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
-- If this fails (it can leave an INVALID index): DROP INDEX CONCURRENTLY IF EXISTS whatsapp_form_sessions_contact_idx, then
-- prisma migrate resolve --rolled-back 20270427110200_form_sessions_contact_idx, then deploy again.
CREATE INDEX CONCURRENTLY whatsapp_form_sessions_contact_idx ON whatsapp_form_sessions (account_id, contact_id, form_id) WHERE contact_id IS NOT NULL;
