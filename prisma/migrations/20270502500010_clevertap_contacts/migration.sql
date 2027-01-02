-- Backlog 276: collects changes of contacts for a workspace connected to CleverTap (functions: 20270502500000_clevertap). One index lookup for
-- every other workspace. Rollback: DROP TRIGGER clevertap_contact_changed ON contacts; DROP TRIGGER clevertap_contact_gone ON contacts;
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270502500010_clevertap_contacts.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TRIGGER clevertap_contact_changed AFTER INSERT OR UPDATE OF phone, name, email, city, opted_in_at, opted_out_at ON contacts -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); writes only for a workspace connected to CleverTap
  FOR EACH ROW EXECUTE FUNCTION clevertap_contact_changed();
CREATE TRIGGER clevertap_contact_gone AFTER DELETE ON contacts -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); writes only for a workspace connected to CleverTap
  FOR EACH ROW EXECUTE FUNCTION clevertap_contact_gone();
COMMIT;
