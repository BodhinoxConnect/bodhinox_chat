-- A07 (176): a member's private saved views of the contact table (behind CONTACT_TOOLS_ENABLED; empty while it is off). Additive: one new table.
-- `view` holds filters, sort, columns and layout (src/lib/contacts/views.ts), ids and fixed words only, never the search text.
-- Not for the worker: the workspace export leaves private views out, like ticket_views. A deleted workspace takes them along (cascade).
-- Rollback: unset the switch; the table can stay. If this fails (lock timeout), nothing is applied:
-- prisma migrate resolve --rolled-back 20270422200000_contact_views, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE contact_views (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  -- Audit identity only (no foreign key): a removed member's views can no longer be reached.
  user_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  view jsonb NOT NULL CHECK (jsonb_typeof(view) = 'object' AND octet_length(view::text) <= 4096),
  position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id)
);
CREATE INDEX contact_views_user_idx ON contact_views (account_id, user_id, position);

ALTER TABLE contact_views ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_views FORCE ROW LEVEL SECURITY;
REVOKE ALL ON contact_views FROM PUBLIC;
CREATE POLICY own_rows ON contact_views FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id())
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id());
GRANT SELECT, INSERT, DELETE, UPDATE (name, view, position) ON contact_views TO bodhinox_app;

COMMIT;
