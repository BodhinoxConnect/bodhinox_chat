-- Backlog 347: "did this contact pay since the campaign" (src/lib/broadcasts/payment-groups.ts) also looks at WhatsApp Pay
-- requests that belong to no order. Without this index that reads every request of the workspace for each recipient.
-- Built CONCURRENTLY so requests stay writable while it builds.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a
-- transaction block. If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index; drop it
-- (DROP INDEX CONCURRENTLY whatsapp_pay_requests_contact_idx) and mark the migration rolled back before re-running.
CREATE INDEX CONCURRENTLY whatsapp_pay_requests_contact_idx ON whatsapp_pay_requests (account_id, contact_id) WHERE contact_id IS NOT NULL;
