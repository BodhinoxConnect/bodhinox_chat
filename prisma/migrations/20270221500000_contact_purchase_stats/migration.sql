-- v1.4-i: automatic best-customer groups (behind RFM_SEGMENTS_ENABLED; nothing writes these tables while it is off).
--
-- contact_purchase_stats: one row per buyer: recency, frequency and spend scores (1 to 5), the one group they give, and
--   big_spender beside it. Derived from orders and replaced every night, so it can be emptied at any time. Agents and above
--   read it (the same as orders); only the worker writes it. The key to contacts follows in 20270221500010.
-- commerce_rfm_state: one row per workspace the nightly job has scored: its currency and the cut points, which a
--   one-contact refresh reuses. While a workspace has no row here, the trigger on orders (20270221500020) queues nothing.
-- crm_rfm_refresh_accounts(): the workspaces with a buyer, and their raw timezone setting (validated in code), for the
--   worker's scheduler only.
--
-- New tables only. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270221500000_contact_purchase_stats.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE contact_purchase_stats (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL,
  currency text NOT NULL,
  orders_count integer NOT NULL CHECK (orders_count >= 1),
  net_minor bigint NOT NULL CHECK (net_minor >= 0),
  first_order_at timestamptz NOT NULL,
  last_order_at timestamptz NOT NULL,
  recency_score smallint NOT NULL CHECK (recency_score BETWEEN 1 AND 5),
  frequency_score smallint NOT NULL CHECK (frequency_score BETWEEN 1 AND 5),
  monetary_score smallint NOT NULL CHECK (monetary_score BETWEEN 1 AND 5),
  segment text NOT NULL CHECK (segment IN ('champions','loyal','new','promising','at_risk','cant_lose','lost')),
  big_spender boolean NOT NULL DEFAULT false,
  computed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, contact_id)
);
CREATE INDEX contact_purchase_stats_segment_idx ON contact_purchase_stats (account_id, segment);
CREATE INDEX contact_purchase_stats_big_spender_idx ON contact_purchase_stats (account_id) WHERE big_spender;
CREATE INDEX contact_purchase_stats_computed_idx ON contact_purchase_stats (account_id, computed_at);

CREATE TABLE commerce_rfm_state (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  currency text NOT NULL,
  buyers integer NOT NULL,
  mode text NOT NULL CHECK (mode IN ('quintiles','fixed')),
  -- {"recency":[4 whole days],"frequency":[4 order counts],"monetary":[4 minor-unit amounts as text]}
  cuts jsonb NOT NULL CHECK (jsonb_typeof(cuts) = 'object'),
  refreshed_at timestamptz NOT NULL
);

-- crm_merge_contacts moves every row that names the merged contact to the kept one, which would clash here when both bought
-- (23505, and the merge would fail). A row never moves: it goes with the merged contact, and the orders that do move queue
-- a refresh of the kept one.
CREATE FUNCTION contact_purchase_stats_stay() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.contact_id IS DISTINCT FROM OLD.contact_id THEN RETURN NULL; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION contact_purchase_stats_stay() FROM PUBLIC;
CREATE TRIGGER contact_purchase_stats_stay BEFORE UPDATE OF contact_id ON contact_purchase_stats
  FOR EACH ROW EXECUTE FUNCTION contact_purchase_stats_stay();

ALTER TABLE contact_purchase_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_purchase_stats FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON contact_purchase_stats FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY worker_write ON contact_purchase_stats FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON contact_purchase_stats TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON contact_purchase_stats TO bodhinox_worker;

ALTER TABLE commerce_rfm_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce_rfm_state FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON commerce_rfm_state FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON commerce_rfm_state FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- FORCE RLS applies to the owner too; this policy lets the orders trigger (SECURITY DEFINER) see whether a row exists.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY commerce_rfm_state_migration_owner ON commerce_rfm_state FOR SELECT TO %I USING (true)', current_user);
END $$;
GRANT SELECT ON commerce_rfm_state TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON commerce_rfm_state TO bodhinox_worker;

CREATE FUNCTION crm_rfm_refresh_accounts() RETURNS TABLE(account_id uuid, timezone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT a.id, s.timezone
  FROM accounts a
  LEFT JOIN workspace_inbox_settings s ON s.account_id = a.id
  WHERE EXISTS (SELECT 1 FROM orders o WHERE o.account_id = a.id AND o.contact_id IS NOT NULL AND o.paid_at IS NOT NULL)
$$;
REVOKE ALL ON FUNCTION crm_rfm_refresh_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_rfm_refresh_accounts() TO bodhinox_worker;

COMMIT;
