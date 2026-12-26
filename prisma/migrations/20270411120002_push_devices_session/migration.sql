-- Phone push, part 1: a phone goes with its sign-in session. Every way to end a session (sign-out, ending it from the
-- device list, a password change or reset, a role change, removal from the workspace) sets auth_sessions.revoked_at, so
-- one trigger there covers them all; the daily clean-up deletes expired sessions, which the foreign key follows.
-- Additive: a foreign key on the new table, one function and one trigger that does nothing for a session without a phone.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270411120002_push_devices_session, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE push_devices ADD CONSTRAINT push_devices_session_fkey FOREIGN KEY (session_id)
  REFERENCES auth_sessions(id) ON DELETE CASCADE NOT VALID;

CREATE FUNCTION crm_drop_phone_of_session() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  DELETE FROM push_devices WHERE session_id = NEW.id;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION crm_drop_phone_of_session() FROM PUBLIC;
CREATE TRIGGER push_devices_session_ended AFTER UPDATE OF revoked_at ON auth_sessions
  FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
  EXECUTE FUNCTION crm_drop_phone_of_session(); -- additive-exception: a brief lock (at most 5 s of waiting), no table scan
COMMIT;
