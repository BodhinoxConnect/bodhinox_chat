-- Backlog 74: moving waiting people to another number (broadcast_recipients.whatsapp_config_id) writes no realtime event, as moving
-- their time does not (20270411041400). The campaign page reads the numbers
-- itself after a move, and one press can move 50,000 people.
--
-- CREATE OR REPLACE: no moment without the trigger, and a lock that lets reads go on. If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270411054300_recipient_outbox_without_number.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE TRIGGER domain_outbox_update AFTER UPDATE ON broadcast_recipients
  FOR EACH ROW WHEN ((to_jsonb(OLD) - 'send_after' - 'whatsapp_config_id') IS DISTINCT FROM (to_jsonb(NEW) - 'send_after' - 'whatsapp_config_id'))
  EXECUTE FUNCTION emit_domain_outbox_event(); -- additive-exception: brief lock, no table scan

COMMIT;
