-- A03 (196, switch INBOX_FIND_TOOLS_ENABLED, off by default): saved inbox views shared with the team, in folders, and one
-- team default. Every view stays private to its maker until shared = true. Row-level security stays enabled and forced and
-- own_rows stays as it is; the checks are validated in 20270413200200, the "one default" index is in 20270413200100.
-- The policies are in force whether or not the switch is on.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413200000_saved_filters_shared, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE saved_filters
  ADD COLUMN shared boolean NOT NULL DEFAULT false,
  ADD COLUMN folder text,
  ADD COLUMN is_default boolean NOT NULL DEFAULT false;
ALTER TABLE saved_filters ADD CONSTRAINT saved_filters_default_shared_check CHECK (shared OR NOT is_default) NOT VALID;
ALTER TABLE saved_filters ADD CONSTRAINT saved_filters_folder_check
  CHECK (folder IS NULL OR (folder = btrim(folder) AND char_length(folder) BETWEEN 1 AND 40)) NOT VALID;

-- Nobody takes a view over: id, account_id, user_id and created_at are fixed once it is saved.
REVOKE UPDATE ON saved_filters FROM bodhinox_app;
GRANT UPDATE (name, filters, position, shared, folder, is_default) ON saved_filters TO bodhinox_app;

-- Members read the shared views of their workspace. Admins change and delete them; a view they change stays shared.
CREATE POLICY shared_read ON saved_filters FOR SELECT TO bodhinox_app -- additive-exception: catalogue change only, on a small table
  USING (account_id = app_account_id() AND shared);
CREATE POLICY shared_admin_update ON saved_filters FOR UPDATE TO bodhinox_app -- additive-exception: catalogue change only, on a small table
  USING (account_id = app_account_id() AND shared AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND shared AND app_write_allowed('admin'));
CREATE POLICY shared_admin_delete ON saved_filters FOR DELETE TO bodhinox_app -- additive-exception: catalogue change only, on a small table
  USING (account_id = app_account_id() AND shared AND app_write_allowed('admin'));

-- RESTRICTIVE, so ANDed with every policy above and own_rows: sharing needs agent; making, changing or deleting the team
-- default needs an owner or admin, never a custom role (its app.account_role is only its level in chats).
CREATE POLICY share_insert ON saved_filters AS RESTRICTIVE FOR INSERT TO bodhinox_app -- additive-exception: catalogue change only, on a small table
  WITH CHECK ((NOT shared OR app_write_allowed('agent')) AND NOT is_default);
CREATE POLICY share_update ON saved_filters AS RESTRICTIVE FOR UPDATE TO bodhinox_app -- additive-exception: catalogue change only, on a small table
  USING (NOT is_default OR (app_write_allowed('admin') AND NOT EXISTS (SELECT 1 FROM account_memberships m
    WHERE m.account_id = app_account_id() AND m.user_id = app_user_id() AND m.custom_role_id IS NOT NULL)))
  WITH CHECK ((NOT shared OR app_write_allowed('agent'))
    AND (NOT is_default OR (app_write_allowed('admin') AND NOT EXISTS (SELECT 1 FROM account_memberships m
      WHERE m.account_id = app_account_id() AND m.user_id = app_user_id() AND m.custom_role_id IS NOT NULL))));
CREATE POLICY share_delete ON saved_filters AS RESTRICTIVE FOR DELETE TO bodhinox_app -- additive-exception: catalogue change only, on a small table
  USING (NOT is_default OR (app_write_allowed('admin') AND NOT EXISTS (SELECT 1 FROM account_memberships m
    WHERE m.account_id = app_account_id() AND m.user_id = app_user_id() AND m.custom_role_id IS NOT NULL)));

COMMIT;
