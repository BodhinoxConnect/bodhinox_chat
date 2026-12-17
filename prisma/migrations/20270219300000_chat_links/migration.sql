-- v1.3-j: tracked chat links and QR codes. /c/<code> records the click and opens wa.me with "(ref CODE)" at the end of the
-- pre-filled text; the customer's message then says which link brought them.
--
-- chat_links: one row per link. The code is public (it is printed on posters), never edited and never reused, so the
--   app role can only archive a link, not delete it.
-- chat_link_clicks: one row per click, kept 90 days. Never an address, a user agent or a query string: only the page the
--   visitor came from (host and path) and a device class. Robots are not stored.
-- chat_link_attributions: the link that brought a message, once per message. No key to messages (the busiest table): the
--   row goes with its conversation or contact.
--
-- The keys to whatsapp_config, tags, contacts and conversations follow in 20270219300010 to 20270219300040, one parent
-- table per transaction. New tables only; inert while CHAT_SOURCE_TRACKING_ENABLED is off. If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270219300000_chat_links.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE chat_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-HJKMNP-Z2-9]{7}$'),
  name text NOT NULL CHECK (char_length(btrim(name)) >= 1 AND char_length(name) <= 80),
  whatsapp_config_id uuid,
  prefill text NOT NULL DEFAULT '' CHECK (char_length(prefill) <= 900),
  tag_id uuid,
  archived_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id)
);
CREATE INDEX chat_links_list_idx ON chat_links (account_id, created_at DESC);

CREATE TABLE chat_link_clicks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  link_id uuid NOT NULL,
  host text CHECK (char_length(host) BETWEEN 1 AND 253),
  path text CHECK (char_length(path) BETWEEN 1 AND 300 AND path LIKE '/%' AND position('?' in path) = 0),
  device text NOT NULL CHECK (device IN ('mobile','tablet','desktop','other')),
  clicked_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id, link_id) REFERENCES chat_links(account_id, id) ON DELETE CASCADE
);
CREATE INDEX chat_link_clicks_link_idx ON chat_link_clicks (account_id, link_id, clicked_at DESC);
CREATE INDEX chat_link_clicks_age_idx ON chat_link_clicks (account_id, clicked_at);

CREATE TABLE chat_link_attributions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  link_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  message_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, message_id),
  FOREIGN KEY (account_id, link_id) REFERENCES chat_links(account_id, id) ON DELETE CASCADE
);
CREATE INDEX chat_link_attributions_contact_idx ON chat_link_attributions (account_id, contact_id, created_at DESC);
CREATE INDEX chat_link_attributions_conversation_idx ON chat_link_attributions (account_id, conversation_id, created_at DESC);
CREATE INDEX chat_link_attributions_link_idx ON chat_link_attributions (account_id, link_id, created_at DESC);

ALTER TABLE chat_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON chat_links FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON chat_links FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT ON chat_links TO bodhinox_app;
GRANT UPDATE (name, whatsapp_config_id, prefill, tag_id, archived_at, updated_at) ON chat_links TO bodhinox_app;
GRANT SELECT ON chat_links TO bodhinox_worker;

ALTER TABLE chat_link_clicks ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_link_clicks FORCE ROW LEVEL SECURITY;
CREATE POLICY admin_read ON chat_link_clicks FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_write ON chat_link_clicks FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON chat_link_clicks TO bodhinox_app;
GRANT SELECT, INSERT, DELETE ON chat_link_clicks TO bodhinox_worker;

ALTER TABLE chat_link_attributions ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_link_attributions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON chat_link_attributions FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON chat_link_attributions FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON chat_link_attributions TO bodhinox_app;
GRANT SELECT, INSERT ON chat_link_attributions TO bodhinox_worker;

-- The only cross-tenant lookup the public route needs: code -> link that is not archived.
CREATE FUNCTION resolve_chat_link(p_code text) RETURNS TABLE (link_id uuid, account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT l.id, l.account_id FROM chat_links l WHERE l.code = p_code AND l.archived_at IS NULL
$$;
-- FORCE RLS applies to the owner too; this policy grants the definer its projection.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY chat_links_migration_owner ON chat_links FOR SELECT TO %I USING (true)', current_user);
END $$;
REVOKE ALL ON FUNCTION resolve_chat_link(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_chat_link(text) TO bodhinox_worker;

COMMIT;
