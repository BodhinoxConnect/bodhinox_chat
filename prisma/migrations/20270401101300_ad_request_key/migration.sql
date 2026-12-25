-- A request key on ad creation (POST /api/meta-ads/drafts: create, duplicate, variant). client_request_id is the id the
-- caller put on the request (clientRequestId) and client_request_hash a SHA-256 of the rest of its body. A repeat of the
-- request is answered with this draft and never makes a second ad; the same id with another body is refused
-- (src/lib/meta-ads/create.ts). Both are NULL for a request without an id.
-- Additive: two nullable columns and one partial unique index on a small table (at most 20 new rows per workspace per
-- hour), so the index is built inside the transaction. The previous release ignores all of it.
-- Tenancy: unchanged; the table's forced row-level security, policies and grants cover the new columns.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270401101300_ad_request_key, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE meta_ad_drafts
  ADD COLUMN client_request_id uuid,
  ADD COLUMN client_request_hash text CHECK (client_request_hash ~ '^[0-9a-f]{64}$');

-- additive-exception: small table (admins make a few ads), so the build holds its lock only for a moment
CREATE UNIQUE INDEX meta_ad_drafts_client_request_key ON meta_ad_drafts (account_id, client_request_id)
  WHERE client_request_id IS NOT NULL;

COMMIT;
