-- Backlog 348: the event feed records refund.completed when a customer refund becomes 'processed' (final), like
-- payment.received in 20261205000000. One event per refund row, so a partial refund is an event with its own amount and a
-- webhook delivered twice adds nothing. Only money that went back: a refund given as store credit (store_credit) has no event.
--
-- The database cannot read PAYMENT_EVENT_TRIGGERS_ENABLED, so the event is recorded either way. While the switch is off the
-- 'events.dispatch' job ends without starting or sending anything (src/lib/events/dispatch.ts): nothing is left to fire when
-- it is turned on. No earlier refund is backfilled. Ids, codes and amounts only. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION domain_events_customer_refunds() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE
  v_contact uuid;
  v_link uuid;
BEGIN
  IF NEW.store_credit OR NEW.status <> 'processed' OR (TG_OP = 'UPDATE' AND OLD.status = 'processed') THEN RETURN NULL; END IF;
  SELECT p.payment_link_id, COALESCE(
    (SELECT o.contact_id FROM orders o WHERE o.account_id = p.account_id AND o.id = p.order_id),
    (SELECT l.contact_id FROM payment_links l WHERE l.account_id = p.account_id AND l.id = p.payment_link_id),
    (SELECT a.contact_id FROM appointments a WHERE a.account_id = p.account_id AND a.id = p.appointment_id))
  INTO v_link, v_contact
  FROM customer_payments p WHERE p.account_id = NEW.account_id AND p.id = NEW.payment_id;
  PERFORM emit_domain_event(NEW.account_id, 'refund.completed', 'refund', NEW.id, v_contact,
    jsonb_build_object('refund_id', NEW.id, 'payment_id', NEW.payment_id, 'order_id', NEW.order_id, 'payment_link_id', v_link,
      'appointment_id', NEW.appointment_id, 'amount_minor', NEW.amount_minor, 'currency', NEW.currency, 'source', NEW.source),
    'refund:' || NEW.id || ':completed');
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION domain_events_customer_refunds() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION domain_events_customer_refunds() TO bodhinox_app,bodhinox_worker;
CREATE TRIGGER customer_refunds_domain_events AFTER INSERT OR UPDATE OF status ON customer_refunds
  FOR EACH ROW EXECUTE FUNCTION domain_events_customer_refunds(); -- additive-exception: event-feed trigger (brief lock, bounded by lock_timeout); writes an event and a job, never blocks or rewrites rows
COMMIT;
