-- v1.4-i: a change to a paid order queues one 'commerce.rfm_refresh_contact' job, so the buyer's best-customer group
-- follows a settlement, refund, cancellation, order edit, connected-store update or contact merge within a minute or two.
--
-- queue_rfm_contact_refresh() runs in every transaction that writes a paid order, whatever RFM_SEGMENTS_ENABLED says. It
-- must never make that write fail or wait:
--   * No commerce_rfm_state row for the workspace (always so until the switch has been on): it only looks and returns.
--   * SECURITY DEFINER: the same for every role that writes orders, whatever that role may do with jobs.
--   * Any error is caught: the order change stands and the nightly job picks the buyer up. Only the SQLSTATE is logged.
--   * The job's key to accounts needs a key-share lock on the workspace row. SKIP LOCKED takes it only when it is free
--     (it is held during a workspace purge, and gone during a workspace delete); otherwise nothing is queued.
--   * One job per contact and minute. Inserting a key another open transaction has just inserted would wait for that
--     transaction, so the shared key is used only under an advisory lock that is tried, never waited for; without it the
--     key is this transaction's own. 256 lock slots, so an update of many orders cannot fill the lock table; two contacts
--     sharing a slot cost at most one extra job.
--   * lock_timeout 50 ms bounds what is left (a table lock held by a migration).
-- The job carries the contact id only. To stop it after the switch was on: DELETE FROM commerce_rfm_state.
-- orders is the only existing table this file locks. If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270221500020_orders_rfm_refresh_trigger.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION queue_rfm_contact_refresh() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET lock_timeout='50ms' AS $$
DECLARE
  v_contact uuid;
  v_key text;
  v_now timestamptz := clock_timestamp();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM commerce_rfm_state s WHERE s.account_id = NEW.account_id) THEN RETURN NULL; END IF;
  PERFORM 1 FROM accounts a WHERE a.id = NEW.account_id FOR KEY SHARE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  FOR v_contact IN
    SELECT DISTINCT c FROM unnest(ARRAY[NEW.contact_id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.contact_id END]) c WHERE c IS NOT NULL
  LOOP
    v_key := 'rfm-contact:' || NEW.account_id || ':' || v_contact || ':' || floor(extract(epoch FROM v_now) / 60)::bigint;
    IF NOT pg_try_advisory_xact_lock(hashtext('rfm-contact-refresh'), hashtext(v_contact::text) & 255) THEN
      v_key := v_key || ':' || pg_current_xact_id();
    END IF;
    INSERT INTO jobs (type, tenant_id, payload, dedupe_key, run_at, max_attempts)
    VALUES ('commerce.rfm_refresh_contact', NEW.account_id, jsonb_build_object('contactId', v_contact), v_key,
      date_trunc('minute', v_now) + interval '1 minute', 3)
    ON CONFLICT (dedupe_key) DO NOTHING;
  END LOOP;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE LOG 'queue_rfm_contact_refresh: not queued (SQLSTATE %)', SQLSTATE;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION queue_rfm_contact_refresh() FROM PUBLIC;

CREATE TRIGGER orders_rfm_refresh_insert AFTER INSERT ON orders
  FOR EACH ROW WHEN (NEW.paid_at IS NOT NULL AND NEW.contact_id IS NOT NULL)
  EXECUTE FUNCTION queue_rfm_contact_refresh(); -- additive-exception: queues a job (brief lock, bounded by lock_timeout); never blocks, fails or rewrites rows
CREATE TRIGGER orders_rfm_refresh_update AFTER UPDATE OF paid_at, status, amount_refunded_minor, total_minor, subtotal_minor, contact_id, currency ON orders
  FOR EACH ROW
  WHEN ((OLD.paid_at IS NOT NULL OR NEW.paid_at IS NOT NULL)
    AND (OLD.paid_at IS DISTINCT FROM NEW.paid_at OR OLD.status IS DISTINCT FROM NEW.status
      OR OLD.amount_refunded_minor IS DISTINCT FROM NEW.amount_refunded_minor OR OLD.total_minor IS DISTINCT FROM NEW.total_minor
      OR OLD.subtotal_minor IS DISTINCT FROM NEW.subtotal_minor OR OLD.contact_id IS DISTINCT FROM NEW.contact_id
      OR OLD.currency IS DISTINCT FROM NEW.currency))
  EXECUTE FUNCTION queue_rfm_contact_refresh(); -- additive-exception: queues a job (brief lock, bounded by lock_timeout); never blocks, fails or rewrites rows

COMMIT;
