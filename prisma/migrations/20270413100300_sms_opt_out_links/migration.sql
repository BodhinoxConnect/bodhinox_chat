-- v2.3-b: the short link in a promotional SMS (/u/<code>) by which a person stops them.
--
-- sms_opt_out_links  a random code per contact; worker role only. A link never expires: an old SMS must still be able to stop them. used_at is
--                    the last time it stopped anything. The rows go with the contact; crm_merge_contacts moves them by the foreign key, so
--                    after a merge a contact can have several and each still works (hence no unique contact_id).
-- resolve_sms_opt_out(text)  the workspace and contact of a code, before a tenant is known (worker role only). Ids only.
-- New, empty table. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413100300_sms_opt_out_links.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE sms_opt_out_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL,
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-Za-z0-9]{10}$'),
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, contact_id) REFERENCES contacts(account_id, id) ON DELETE CASCADE
);
CREATE INDEX sms_opt_out_links_contact_idx ON sms_opt_out_links (account_id, contact_id);
ALTER TABLE sms_opt_out_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE sms_opt_out_links FORCE ROW LEVEL SECURITY;
REVOKE ALL ON sms_opt_out_links FROM PUBLIC;
CREATE POLICY worker_all ON sms_opt_out_links FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT, UPDATE (used_at) ON sms_opt_out_links TO bodhinox_worker;

CREATE FUNCTION resolve_sms_opt_out(p_code text) RETURNS TABLE (account_id uuid, contact_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT l.account_id, l.contact_id FROM sms_opt_out_links l WHERE l.code = p_code
$$;
-- FORCE RLS applies to the owner too; this policy grants the definer its projection.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY sms_opt_out_links_migration_owner ON sms_opt_out_links FOR SELECT TO %I USING (true)', current_user);
END $$;
REVOKE ALL ON FUNCTION resolve_sms_opt_out(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_sms_opt_out(text) TO bodhinox_worker;

COMMIT;
