-- Backlog 180: the sends of one form in a period.
-- A single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
-- If this fails (it can leave an INVALID index): DROP INDEX CONCURRENTLY IF EXISTS whatsapp_form_sessions_sent_idx, then
-- prisma migrate resolve --rolled-back 20270427110100_form_sends_idx, then deploy again.
CREATE INDEX CONCURRENTLY whatsapp_form_sessions_sent_idx ON whatsapp_form_sessions (account_id, form_id, sent_at) WHERE sent_at IS NOT NULL;
