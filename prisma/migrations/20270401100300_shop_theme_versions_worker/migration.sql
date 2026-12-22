-- Store builder: a planned publish keeps its copy in the versions too, and versions can have a name. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- additive-exception: one more policy for the worker role; nothing the app role can do changes
CREATE POLICY worker_write ON shop_theme_versions FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT, DELETE ON shop_theme_versions TO bodhinox_worker;
ALTER TABLE shop_theme_versions ADD COLUMN name text;
ALTER TABLE shop_theme_versions ADD CONSTRAINT shop_theme_versions_name_check
  CHECK (name IS NULL OR char_length(btrim(name)) BETWEEN 1 AND 60) NOT VALID;
GRANT UPDATE (name) ON shop_theme_versions TO bodhinox_app;
COMMIT;
