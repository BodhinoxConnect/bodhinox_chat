-- v2.4-f (wave 25 integration): contact merge with web form drafts.
-- crm_merge_contacts moves every foreign key to contacts with one plain UPDATE. When both contacts have an open draft of the same
-- form that breaks web_form_drafts_open_contact_key (23505) and the whole merge fails. As for crm_record_links: the kept contact's
-- open draft stays, and the other open draft is left on the merged contact and goes with it (ON DELETE CASCADE). Every other draft
-- (finished ones, other forms) moves to the kept contact as before. The app never changes contact_id, so only the merge meets this.
-- New function and trigger only; nothing existing changes.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270303200100_web_form_drafts_merge.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION web_form_drafts_keep_one() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.status = 'open' AND NEW.contact_id IS NOT NULL AND NEW.contact_id IS DISTINCT FROM OLD.contact_id
     AND EXISTS (SELECT 1 FROM web_form_drafts d
       WHERE d.account_id = NEW.account_id AND d.form_id = NEW.form_id AND d.contact_id = NEW.contact_id
         AND d.status = 'open' AND d.id <> OLD.id) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION web_form_drafts_keep_one() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION web_form_drafts_keep_one() TO bodhinox_app, bodhinox_worker;
-- additive-exception: a BEFORE UPDATE trigger on a new, small table; the lock is brief and lock_timeout bounds it.
CREATE TRIGGER keep_one_open_draft BEFORE UPDATE OF contact_id ON web_form_drafts
  FOR EACH ROW EXECUTE FUNCTION web_form_drafts_keep_one();
COMMIT;
