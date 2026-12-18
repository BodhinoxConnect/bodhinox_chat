-- v2.4-e1: sign-ups from the link-in-bio page's form, behind LINK_PAGE_V2_ENABLED. New table only.
-- A sign-up is an unverified lead typed by an anonymous visitor. It is kept here and nowhere else: it never creates or
-- changes a contact, never tags one and never grants any opt-in (master plan section 10.1). Staff read the list and add a
-- contact by hand. One row per address per workspace (a repeat sign-up changes nothing). Written by the worker role from
-- the public route; the app role only reads. Kept 365 days (src/lib/jobs/data-retention.ts, step link_page_signups).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270303100010_link_page_signups.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE link_page_signups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254 AND email = lower(btrim(email))),
  name text CHECK (name IS NULL OR char_length(name) BETWEEN 1 AND 100),
  -- What the visitor typed (E.164), unverified: never copied to contacts.phone or used to send anything.
  typed_phone text CHECK (typed_phone IS NULL OR char_length(typed_phone) BETWEEN 7 AND 20),
  -- When the visitor ticked "email me news and offers". A record only: it grants no opt-in anywhere.
  consent_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, email)
);
CREATE INDEX link_page_signups_list_idx ON link_page_signups (account_id, created_at DESC);

ALTER TABLE link_page_signups ENABLE ROW LEVEL SECURITY;
ALTER TABLE link_page_signups FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON link_page_signups FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY worker_insert ON link_page_signups FOR INSERT TO bodhinox_worker
  WITH CHECK (account_id = app_account_id());
CREATE POLICY worker_delete ON link_page_signups FOR DELETE TO bodhinox_worker
  USING (account_id = app_account_id());
GRANT SELECT ON link_page_signups TO bodhinox_app;
GRANT SELECT, INSERT, DELETE ON link_page_signups TO bodhinox_worker;

COMMIT;
