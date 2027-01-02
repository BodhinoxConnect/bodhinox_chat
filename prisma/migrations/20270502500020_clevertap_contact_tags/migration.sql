-- Backlog 276: collects changes of contact_tags for a workspace connected to CleverTap (functions: 20270502500000_clevertap). One index lookup for
-- every other workspace. Rollback: DROP TRIGGER clevertap_tag_changed ON contact_tags;
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270502500020_clevertap_contact_tags.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TRIGGER clevertap_tag_changed AFTER INSERT OR DELETE ON contact_tags -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); writes only for a workspace connected to CleverTap
  FOR EACH ROW EXECUTE FUNCTION clevertap_tag_changed();
COMMIT;
