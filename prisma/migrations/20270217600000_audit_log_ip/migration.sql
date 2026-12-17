-- v1.4-o: the caller's IP address on audit rows.
--
-- audit_logs.ip is filled by its column default from the transaction-local
-- setting app.client_ip (withTenant and setAuditIp set it), so the existing
-- INSERTs need no edit. No setting, or a value that is not an address, gives
-- NULL: an audit write never fails because of its IP.
-- The worker role may only clear an ip (the 180-day retention sweep), one
-- workspace at a time. The app and auth roles cannot change a stored row.
-- A row whose workspace is gone (ON DELETE SET NULL) keeps no ip, so the
-- per-workspace sweep covers every stored address.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION app_client_ip() RETURNS inet
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE v text := nullif(current_setting('app.client_ip', true), '');
BEGIN
  IF v IS NULL THEN RETURN NULL; END IF;
  BEGIN
    RETURN v::inet;
  EXCEPTION WHEN others THEN
    RETURN NULL;
  END;
END $$;

-- Two steps on purpose: adding the column with this default would rewrite the table.
ALTER TABLE audit_logs ADD COLUMN ip inet;
ALTER TABLE audit_logs ALTER COLUMN ip SET DEFAULT app_client_ip();

CREATE FUNCTION audit_logs_ip_needs_account() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.ip := NULL;
  RETURN NEW;
END $$;
-- additive-exception: a brief lock (lock_timeout 5s); the trigger only clears an ip and fires on no existing row.
CREATE TRIGGER audit_logs_ip_needs_account BEFORE INSERT OR UPDATE OF account_id ON audit_logs
  FOR EACH ROW WHEN (NEW.account_id IS NULL AND NEW.ip IS NOT NULL)
  EXECUTE FUNCTION audit_logs_ip_needs_account();

GRANT UPDATE (ip) ON audit_logs TO bodhinox_worker;
-- additive-exception: a brief lock (lock_timeout 5s); lets the worker clear an ip, changes no existing access.
CREATE POLICY audit_ip_expire ON audit_logs FOR UPDATE TO bodhinox_worker
  USING (account_id = app_account_id() AND ip IS NOT NULL)
  WITH CHECK (account_id = app_account_id() AND ip IS NULL);

COMMIT;
