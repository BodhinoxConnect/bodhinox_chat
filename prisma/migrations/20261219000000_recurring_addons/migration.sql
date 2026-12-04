-- Recurring add-ons: extra seats, WhatsApp numbers, Instagram accounts,
-- practitioners and storage renew with the subscription until cancelled
-- (src/lib/billing/addons.ts). AI message packs stay one-time.
--
-- add_ons.renews: true while a recurring add-on renews at its period end.
--   Set on purchase for every kind but ai_messages; cancelling clears it (the
--   add-on stays active until its period ends). Rows bought before this release
--   keep false: they were sold as one-time and end with their period.
-- add_ons.renews_add_on_id: the row a renewal continues. Unique, so one row can
--   be renewed at most once: a replayed webhook or a second worker queueing the
--   same renewal inserts nothing (ON CONFLICT (renews_add_on_id) DO NOTHING).
--   A composite foreign key keeps it inside the same workspace. A renewal is
--   written 'pending' with provider_marker false (not yet sent to the provider)
--   and claimed (provider_marker true) before the provider is called.
-- crm_accounts_with_pending_addons() also lists workspaces with an unsent
-- renewal, so the billing sweep charges it if the job that queued it stopped.
-- Tenancy: the existing add_ons RLS policies and grants cover the new columns.
-- Additive.
SET LOCAL lock_timeout = '5s';

ALTER TABLE add_ons ADD COLUMN renews boolean NOT NULL DEFAULT false;
ALTER TABLE add_ons ADD COLUMN renews_add_on_id uuid;
ALTER TABLE add_ons ADD CONSTRAINT add_ons_renews_add_on_fkey FOREIGN KEY (account_id, renews_add_on_id) REFERENCES add_ons(account_id, id) NOT VALID;
CREATE UNIQUE INDEX add_ons_renews_add_on_key ON add_ons(renews_add_on_id); -- additive-exception: add_ons is a small table (a few rows per workspace)
ALTER TABLE add_ons ADD CONSTRAINT add_ons_renews_kind_check CHECK (NOT renews OR kind <> 'ai_messages') NOT VALID;
ALTER TABLE add_ons VALIDATE CONSTRAINT add_ons_renews_kind_check;
ALTER TABLE add_ons ADD CONSTRAINT add_ons_renewal_kind_check CHECK (renews_add_on_id IS NULL OR (kind <> 'ai_messages' AND renews_add_on_id <> id)) NOT VALID;
ALTER TABLE add_ons VALIDATE CONSTRAINT add_ons_renewal_kind_check;

CREATE OR REPLACE FUNCTION crm_accounts_with_pending_addons() RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT DISTINCT a.account_id FROM add_ons a
  WHERE a.status = 'pending' AND (a.provider_marker OR a.renews_add_on_id IS NOT NULL)
    AND a.created_at < now() - interval '2 minutes' AND a.created_at > now() - interval '8 days'
$$;
REVOKE ALL ON FUNCTION crm_accounts_with_pending_addons() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_accounts_with_pending_addons() TO bodhinox_worker;
