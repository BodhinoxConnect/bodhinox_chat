-- Backlog 318: messages.pricing_subtype, Meta's detailed reason in the `pricing` object of a status webhook ('free_tier', 'paid_exempt').
-- Written beside pricing_category, pricing_type and pricing_billable (20270128170000), only while INBOX_REPORTS_ENABLED is on. Empty for
-- older messages: nullable, no default, no backfill, no check, so nothing is scanned or rewritten. The value is checked in code
-- (src/lib/whatsapp/status-pricing.ts).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411050000_messages_pricing_subtype, then run it again.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE messages ADD COLUMN pricing_subtype text;

COMMIT;
