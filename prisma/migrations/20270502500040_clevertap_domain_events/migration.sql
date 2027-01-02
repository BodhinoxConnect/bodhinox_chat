-- Backlog 276: collects changes of domain_events for a workspace connected to CleverTap (functions: 20270502500000_clevertap). One index lookup for
-- every other workspace. Rollback: DROP TRIGGER clevertap_domain_event ON domain_events;
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270502500040_clevertap_domain_events.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TRIGGER clevertap_domain_event AFTER INSERT ON domain_events -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); writes only for a workspace connected to CleverTap
  FOR EACH ROW WHEN (NEW.contact_id IS NOT NULL AND NEW.type IN ('order.created','order.paid','order.shipped','order.delivered','order.returned','form.submitted'))
  EXECUTE FUNCTION clevertap_domain_event();
COMMIT;
