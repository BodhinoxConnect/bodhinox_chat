-- ca1-a: an AI call outlives its contact, and crm_merge_contacts finds and moves the calls through this key.
-- An agent may delete a contact, but only an admin with voice.settings a call, after its end and audited: so a deleted contact's calls
-- stay, also a running one, and take its number over. "Erase all data" and the hourly clean-up then find them as an unknown caller's.
-- "Erase all data" itself deletes the calls first (src/lib/privacy/contact-erasure.ts).
-- One existing table per file: one transaction must never hold locks on two parent tables.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270401210200_voice_calls_contact_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete or merge locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE contacts IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE voice_calls ADD CONSTRAINT voice_calls_contact_fkey FOREIGN KEY (account_id, contact_id)
  REFERENCES contacts(account_id, id) ON DELETE SET NULL (contact_id) NOT VALID; -- validated in 20270401210500

-- FORCE RLS binds the owner of the function below too: without this policy it would silently change nothing.
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY voice_call_unlink_owner ON voice_calls FOR UPDATE TO %I USING (true) WITH CHECK (true)', current_user);
  END IF;
END $$; -- additive-exception: catalog-only owner policy on a table that is still empty

-- BEFORE the delete: afterwards the number is gone. '00' is read as '+', as in src/lib/voice/caller-number.ts.
CREATE FUNCTION crm_voice_calls_keep_number() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  UPDATE voice_calls SET contact_id = NULL, remote_phone = substring(regexp_replace(OLD.phone_normalized, '^00', '') FROM '^[0-9]{5,15}$')
  WHERE account_id = OLD.account_id AND contact_id = OLD.id;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION crm_voice_calls_keep_number() FROM PUBLIC;
CREATE TRIGGER contacts_voice_calls_keep_number BEFORE DELETE ON contacts -- additive-exception: BEFORE ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); one indexed update, of no row for a contact without AI calls
  FOR EACH ROW EXECUTE FUNCTION crm_voice_calls_keep_number();
COMMIT;
