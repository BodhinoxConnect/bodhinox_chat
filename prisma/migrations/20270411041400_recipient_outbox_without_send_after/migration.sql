-- Backlog 92: a move of a person's time alone (broadcast_recipients.send_after) writes no realtime event. The browser never sees
-- that column, and a campaign of 50,000 people would write 50,000 events each time its times are given or moved.
--
-- domain_outbox stays for new and deleted rows; every other change of a row still writes its event through the second trigger.
-- CREATE OR REPLACE: no moment without the trigger, and a lock that lets reads go on. If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270411041400_recipient_outbox_without_send_after.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE TRIGGER domain_outbox AFTER INSERT OR DELETE ON broadcast_recipients
  FOR EACH ROW EXECUTE FUNCTION emit_domain_outbox_event(); -- additive-exception: brief lock, no table scan
CREATE TRIGGER domain_outbox_update AFTER UPDATE ON broadcast_recipients
  FOR EACH ROW WHEN ((to_jsonb(OLD) - 'send_after') IS DISTINCT FROM (to_jsonb(NEW) - 'send_after'))
  EXECUTE FUNCTION emit_domain_outbox_event(); -- additive-exception: brief lock, no table scan

COMMIT;
