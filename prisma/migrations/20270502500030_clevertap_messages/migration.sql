-- Backlog 276: collects changes of messages for a workspace connected to CleverTap (functions: 20270502500000_clevertap). One index lookup for
-- every other workspace. Rollback: DROP TRIGGER clevertap_message_added ON messages; DROP TRIGGER clevertap_message_status ON messages;
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270502500030_clevertap_messages.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TRIGGER clevertap_message_added AFTER INSERT ON messages -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); writes only for a workspace connected to CleverTap
  FOR EACH ROW EXECUTE FUNCTION clevertap_message_changed();
CREATE TRIGGER clevertap_message_status AFTER UPDATE OF status ON messages -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); writes only for a workspace connected to CleverTap
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION clevertap_message_changed();
COMMIT;
