-- Khaga Support link (support-link/v1, docs/support-link/support-link-v1.md; plan docs/v1-ui/P2-SUPPORT-PLAN.md
-- §2, §12 and §13): the signed server-to-server link between chat and the SOP support app.
--
-- Outbound (chat -> SOP). The app writes a support_link_outbox row in the same transaction as the
-- member's change (hand-off, message, resolve, rating) and the worker writes workspace.deleted before a
-- purge. Two triggers on the outbox, both SECURITY DEFINER so the app role still only INSERTs:
--   support_link_outbox_number  BEFORE INSERT: numbers the event per conversation (support_conversations
--     .link_seq) and writes event_id, seq, account_id and conversation_id into the stored envelope, so
--     what is sent always matches the row.
--   support_link_outbox_enqueue AFTER INSERT: queues one 'support.link_deliver' job (dedupe
--     support-link:<event id>, lane support:<conversation or workspace>, 8 attempts: 10 s .. 4 h). The job
--     carries no tenant (tenant_id NULL) so a workspace purge does not cascade it away, and ids only.
-- A row that used up its attempts is 'failed' and stays until an operator retries it from the platform
-- console (crm_platform_support_link_retry, audited). Nothing clears it automatically.
--
-- Inbound (SOP -> chat). crm_support_link_apply applies one verified event to the member's thread:
-- projection columns (ticket_key, ticket_status, assignee_name, closed_at, status), a system status line
-- (system_event) or a staff reply. The caller inserts the receipt and creates the notification and audit
-- row in the same transaction (src/lib/support/link/receive.ts). crm_support_link_changes serves the
-- catch-up feed; crm_support_link_stuck finds pending events whose job is gone (link was off, or a lease
-- ran out). These three are EXECUTE for bodhinox_worker only.
--
-- Platform console (read only, plus Retry of a failed event): crm_platform_support_tickets (projection
-- counts and the ticket list: keys, statuses and first names, never subjects or text) and
-- crm_platform_support_link_health, EXECUTE for bodhinox_platform only.
--
-- Additive: new functions and two triggers on support_link_outbox (a table with no traffic until this
-- release), and one support_messages check loosened so an assignment status line can carry the staff
-- member's first name (staff_name) for the Support panel (validated in 20270123000100_support_link_validate).
SET LOCAL lock_timeout = '5s';

-- A system line may carry staff_name (ticket_assigned / ticket_reassigned: "<name> is handling your
-- ticket", translated in the panel from system_event + staff_name). staff_email stays staff-only.
-- These two replace C1's CHECK (author = 'staff' OR (staff_name IS NULL AND staff_email IS NULL)),
-- which every existing row satisfies, so they validate trivially. support_messages has no traffic yet
-- (Khaga Support is behind KHAGA_SUPPORT_ENABLED).
ALTER TABLE support_messages ADD CONSTRAINT support_messages_staff_name_author_check
  CHECK (author IN ('staff', 'system') OR staff_name IS NULL) NOT VALID;
ALTER TABLE support_messages ADD CONSTRAINT support_messages_staff_email_author_check
  CHECK (author = 'staff' OR staff_email IS NULL) NOT VALID;
-- Drops C1's stricter staff_name/staff_email check (found by its definition), replaced by the two above.
DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint WHERE conrelid = 'support_messages'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) = 'CHECK (((author = ''staff''::text) OR ((staff_name IS NULL) AND (staff_email IS NULL))))';
  IF c IS NOT NULL THEN EXECUTE format('ALTER TABLE support_messages DROP CONSTRAINT %I', c); END IF; -- additive-exception: C1's stricter check, replaced by the two above
END $$;

CREATE FUNCTION support_link_outbox_number() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE next_seq integer;
BEGIN
  IF NEW.conversation_id IS NOT NULL THEN
    UPDATE support_conversations SET link_seq = link_seq + 1
      WHERE account_id = NEW.account_id AND id = NEW.conversation_id
      RETURNING link_seq INTO next_seq;
    IF next_seq IS NULL THEN RAISE EXCEPTION 'unknown_conversation'; END IF;
    NEW.seq := next_seq;
  ELSE
    NEW.seq := 0;
  END IF;
  NEW.payload := NEW.payload || jsonb_build_object('event_id', NEW.id, 'account_id', NEW.account_id,
    'conversation_id', NEW.conversation_id, 'seq', CASE WHEN NEW.conversation_id IS NULL THEN NULL ELSE NEW.seq END);
  NEW.status := 'pending';
  NEW.attempts := 0;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION support_link_outbox_number() FROM PUBLIC;

CREATE FUNCTION support_link_outbox_enqueue() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts, lane_key)
  VALUES ('support.link_deliver', NULL, jsonb_build_object('outboxId', NEW.id, 'accountId', NEW.account_id),
    'support-link:' || NEW.id::text, now(), 8, 'support:' || COALESCE(NEW.conversation_id, NEW.account_id)::text)
  ON CONFLICT (dedupe_key) DO NOTHING;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION support_link_outbox_enqueue() FROM PUBLIC;

CREATE TRIGGER support_link_outbox_number BEFORE INSERT ON support_link_outbox
  FOR EACH ROW EXECUTE FUNCTION support_link_outbox_number(); -- additive-exception: new table from 20270122000000 with no rows or traffic yet; brief lock bounded by lock_timeout
CREATE TRIGGER support_link_outbox_enqueue AFTER INSERT ON support_link_outbox
  FOR EACH ROW EXECUTE FUNCTION support_link_outbox_enqueue(); -- additive-exception: new table from 20270122000000 with no rows or traffic yet; brief lock bounded by lock_timeout

-- One SOP event applied to the member's thread. Returns { requester, ticket_key, event, notify, changed }.
-- Raises 'unknown_conversation' (no such handed-off thread in this workspace) or 'invalid'; the caller's
-- transaction (with the receipt) rolls back, so the SOP app redelivers later.
CREATE FUNCTION crm_support_link_apply(p_account uuid, p_conversation uuid, p_kind text, p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE
  c support_conversations%ROWTYPE;
  v_key text := NULLIF(btrim(COALESCE(p_data->>'ticket_key', '')), '');
  v_status text := p_data->>'status';
  v_ref text := NULLIF(btrim(COALESCE(p_data->>'agent_ref', '')), '');
  v_name text := NULLIF(left(split_part(btrim(COALESCE(p_data->>'display_name', '')), ' ', 1), 80), '');
  v_email text := NULLIF(btrim(COALESCE(p_data->>'email', '')), '');
  v_event text;
  v_body text;
  v_notify text;
  v_changed boolean := true;
  v_msg jsonb;
  v_msg_id uuid;
  v_msg_body text;
  v_msg_at timestamptz;
  v_rows integer;
BEGIN
  IF p_account IS NULL OR p_account IS DISTINCT FROM app_account_id() OR p_conversation IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'invalid';
  END IF;
  IF v_key IS NOT NULL AND v_key !~ '^CS-[0-9]{4,9}$' THEN RAISE EXCEPTION 'invalid'; END IF;
  IF v_ref IS NOT NULL AND char_length(v_ref) > 100 THEN RAISE EXCEPTION 'invalid'; END IF;
  IF v_email IS NOT NULL AND (char_length(v_email) > 254 OR char_length(v_email) < 3) THEN v_email := NULL; END IF;

  SELECT * INTO c FROM support_conversations WHERE account_id = p_account AND id = p_conversation FOR UPDATE;
  IF NOT FOUND OR c.handed_off_at IS NULL THEN RAISE EXCEPTION 'unknown_conversation'; END IF;

  IF p_kind = 'ticket.queued' THEN
    IF v_key IS NULL THEN RAISE EXCEPTION 'invalid'; END IF;
    UPDATE support_conversations SET ticket_key = v_key, ticket_status = 'new', assignee_name = NULL, closed_at = NULL
      WHERE account_id = p_account AND id = p_conversation;
    v_event := 'ticket_queued';
    v_body := format('We''ve received your request. Ticket %s is in the queue.', v_key);
    v_notify := 'queued';

  ELSIF p_kind = 'ticket.assigned' THEN
    IF v_status IS NULL OR v_status NOT IN ('new','open','pending','on_hold','solved','closed') THEN RAISE EXCEPTION 'invalid'; END IF;
    IF v_ref IS NULL THEN
      UPDATE support_conversations SET ticket_key = COALESCE(v_key, ticket_key), ticket_status = v_status, assignee_name = NULL
        WHERE account_id = p_account AND id = p_conversation;
      v_event := 'ticket_unassigned';
      v_body := 'Your ticket is back in the queue.';
    ELSE
      IF v_name IS NULL THEN RAISE EXCEPTION 'invalid'; END IF;
      UPDATE support_conversations SET ticket_key = COALESCE(v_key, ticket_key), ticket_status = v_status, assignee_name = v_name
        WHERE account_id = p_account AND id = p_conversation;
      IF COALESCE((p_data->>'reassigned')::boolean, false) THEN
        v_event := 'ticket_reassigned';
        v_body := format('%s from Bodhinox Support is now handling your ticket.', v_name);
      ELSE
        v_event := 'ticket_assigned';
        v_body := format('%s from Bodhinox Support is handling your ticket.', v_name);
      END IF;
      v_notify := 'assigned';
    END IF;

  ELSIF p_kind = 'staff.message.created' THEN
    v_msg := p_data->'message';
    IF jsonb_typeof(v_msg) IS DISTINCT FROM 'object' OR v_ref IS NULL OR v_name IS NULL THEN RAISE EXCEPTION 'invalid'; END IF;
    BEGIN
      v_msg_id := (v_msg->>'id')::uuid;
      v_msg_at := COALESCE((v_msg->>'occurred_at')::timestamptz, now());
    EXCEPTION WHEN others THEN RAISE EXCEPTION 'invalid';
    END;
    v_msg_body := btrim(COALESCE(v_msg->>'body', ''));
    IF v_msg_id IS NULL OR char_length(v_msg_body) NOT BETWEEN 1 AND 4000 THEN RAISE EXCEPTION 'invalid'; END IF;
    INSERT INTO support_messages(id, account_id, conversation_id, author, staff_ref, staff_name, staff_email, body, created_at)
      VALUES (v_msg_id, p_account, p_conversation, 'staff', v_ref, v_name, v_email, v_msg_body, LEAST(v_msg_at, now()))
      ON CONFLICT (id) DO NOTHING;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      v_changed := false;
    ELSE
      UPDATE support_conversations SET ticket_key = COALESCE(v_key, ticket_key), last_author = 'staff', last_message_at = now()
        WHERE account_id = p_account AND id = p_conversation;
      v_notify := 'reply';
    END IF;

  ELSIF p_kind = 'ticket.status' THEN
    IF v_status IS NULL OR v_status NOT IN ('open','pending','on_hold','solved','closed') THEN RAISE EXCEPTION 'invalid'; END IF;
    IF c.ticket_status IS NOT DISTINCT FROM v_status THEN
      v_changed := false;
    ELSE
      IF v_status IN ('solved','closed') THEN
        UPDATE support_conversations SET ticket_key = COALESCE(v_key, ticket_key), ticket_status = v_status, status = 'resolved',
          resolved_at = COALESCE(resolved_at, now()), closed_at = CASE WHEN v_status = 'closed' THEN now() ELSE NULL END
          WHERE account_id = p_account AND id = p_conversation;
      ELSE
        UPDATE support_conversations SET ticket_key = COALESCE(v_key, ticket_key), ticket_status = v_status, status = 'open',
          resolved_at = NULL, closed_at = NULL
          WHERE account_id = p_account AND id = p_conversation;
      END IF;
      IF v_status = 'pending' THEN
        v_event := 'ticket_pending'; v_body := 'We''re waiting for your reply.'; v_notify := 'pending';
      ELSIF v_status = 'solved' THEN
        v_event := 'ticket_solved'; v_body := 'Your ticket was resolved.'; v_notify := 'resolved';
      ELSIF v_status = 'closed' THEN
        v_event := 'ticket_closed'; v_body := 'This ticket is closed. Reply to open a follow-up.';
      ELSIF v_status = 'on_hold' THEN
        v_event := 'ticket_on_hold'; v_body := 'Your ticket is on hold.';
      ELSIF v_ref IS NOT NULL THEN
        -- Open again by the support team (a customer's own message reopens it without a status line).
        v_event := 'ticket_reopened'; v_body := 'Your ticket is open again.';
      END IF;
    END IF;

  ELSIF p_kind IN ('csat.requested', 'ticket.viewed') THEN
    -- The rating card follows ticket_status; a view is audited by the caller. Nothing to change here.
    v_changed := false;
  ELSE
    RAISE EXCEPTION 'invalid';
  END IF;

  IF v_event IS NOT NULL THEN
    -- Assignment lines carry the staff member's first name for the panel's translated line.
    INSERT INTO support_messages(account_id, conversation_id, author, system_event, staff_name, body)
      VALUES (p_account, p_conversation, 'system', v_event,
        CASE WHEN v_event IN ('ticket_assigned', 'ticket_reassigned') THEN v_name END, v_body);
    UPDATE support_conversations SET last_author = 'system', last_message_at = now()
      WHERE account_id = p_account AND id = p_conversation;
  END IF;

  RETURN jsonb_build_object('requester', c.user_id,
    'ticket_key', COALESCE(v_key, c.ticket_key), 'event', v_event, 'notify', v_notify, 'changed', v_changed);
END $$;
REVOKE ALL ON FUNCTION crm_support_link_apply(uuid, uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_support_link_apply(uuid, uuid, text, jsonb) TO bodhinox_worker;

-- The catch-up feed (POST /api/support-link/v1/changes): every outbox event of every workspace after the
-- keyset cursor, oldest first. Only events older than a minute: a transaction still open when the cursor
-- moved past its timestamp (at most 30 s) has committed by then, so the cursor never skips one.
CREATE FUNCTION crm_support_link_changes(p_after_at timestamptz, p_after_id uuid, p_limit integer)
RETURNS TABLE(id uuid, created_at timestamptz, payload jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT o.id, o.created_at, o.payload FROM support_link_outbox o
  WHERE o.created_at < now() - interval '1 minute'
    AND (p_after_at IS NULL OR (o.created_at, o.id) > (p_after_at, COALESCE(p_after_id, '00000000-0000-0000-0000-000000000000'::uuid)))
  ORDER BY o.created_at, o.id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500)
$$;
REVOKE ALL ON FUNCTION crm_support_link_changes(timestamptz, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_support_link_changes(timestamptz, uuid, integer) TO bodhinox_worker;

-- Pending events with no live job (the link was off when their job ran, or a lease ran out): the oldest
-- pending event of each conversation, for the worker's sweep to queue again.
CREATE FUNCTION crm_support_link_stuck(p_limit integer)
RETURNS TABLE(id uuid, account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT o.id, o.account_id FROM support_link_outbox o
  WHERE o.status = 'pending' AND o.created_at < now() - interval '30 seconds'
    AND NOT EXISTS (SELECT 1 FROM support_link_outbox e WHERE e.status = 'pending' AND e.conversation_id = o.conversation_id
      AND e.account_id = o.account_id AND e.seq < o.seq)
    AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key = 'support-link:' || o.id::text AND j.status IN ('pending','running'))
  ORDER BY o.created_at, o.id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500)
$$;
REVOKE ALL ON FUNCTION crm_support_link_stuck(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_support_link_stuck(integer) TO bodhinox_worker;

-- Console: Khaga Support tickets from chat's own projection (used when the SOP app's live stats are
-- unreachable, and for the ticket list). Keys, statuses, first names and workspace names only.
CREATE FUNCTION crm_platform_support_tickets(p_limit integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH t AS (
    SELECT c.id, c.account_id, c.ticket_key, c.ticket_status, c.assignee_name, c.handed_off_at, c.last_message_at,
      c.resolved_at, c.csat, c.csat_at
    FROM support_conversations c WHERE c.ticket_key IS NOT NULL
  )
  SELECT jsonb_build_object(
    'new_unassigned', (SELECT count(*) FROM t WHERE ticket_status = 'new' AND assignee_name IS NULL),
    'open', (SELECT count(*) FROM t WHERE ticket_status = 'open'),
    'pending', (SELECT count(*) FROM t WHERE ticket_status = 'pending'),
    'on_hold', (SELECT count(*) FROM t WHERE ticket_status = 'on_hold'),
    'solved_today', (SELECT count(*) FROM t WHERE ticket_status IN ('solved','closed')
      AND resolved_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
    'csat_pct_30d', (SELECT CASE WHEN count(*) = 0 THEN NULL
      ELSE round(100.0 * count(*) FILTER (WHERE csat = 'good') / count(*)) END FROM t WHERE csat_at > now() - interval '30 days'),
    'workspaces', COALESCE((SELECT jsonb_agg(w ORDER BY w.open DESC, w.name) FROM (
      SELECT t.account_id, a.name, count(*) AS open FROM t JOIN accounts a ON a.id = t.account_id
      WHERE t.ticket_status IN ('new','open','pending','on_hold') GROUP BY t.account_id, a.name) w), '[]'::jsonb),
    'tickets', COALESCE((SELECT jsonb_agg(x ORDER BY x.last_message_at DESC, x.ticket_key) FROM (
      SELECT t.ticket_key, t.account_id, a.name AS account_name, t.ticket_status, t.assignee_name, t.handed_off_at,
        t.last_message_at FROM t JOIN accounts a ON a.id = t.account_id
      ORDER BY t.last_message_at DESC, t.ticket_key LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 200)) x), '[]'::jsonb))
$$;
REVOKE ALL ON FUNCTION crm_platform_support_tickets(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_support_tickets(integer) TO bodhinox_platform;

-- Console: link health. Counts, times and the failed events (kind, workspace, attempts, error code; never a payload).
CREATE FUNCTION crm_platform_support_link_health()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT jsonb_build_object(
    'pending', (SELECT count(*) FROM support_link_outbox WHERE status = 'pending'),
    'failed', (SELECT count(*) FROM support_link_outbox WHERE status = 'failed'),
    'oldest_pending_at', (SELECT min(created_at) FROM support_link_outbox WHERE status = 'pending'),
    'last_delivered_at', (SELECT max(delivered_at) FROM support_link_outbox WHERE status = 'delivered'),
    'last_received_at', (SELECT max(received_at) FROM support_link_receipts),
    'failed_events', COALESCE((SELECT jsonb_agg(f ORDER BY f.created_at DESC) FROM (
      SELECT o.id, o.kind, o.account_id, a.name AS account_name, o.attempts, o.last_error, o.created_at, o.updated_at
      FROM support_link_outbox o LEFT JOIN accounts a ON a.id = o.account_id
      WHERE o.status = 'failed' ORDER BY o.created_at DESC LIMIT 50) f), '[]'::jsonb))
$$;
REVOKE ALL ON FUNCTION crm_platform_support_link_health() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_support_link_health() TO bodhinox_platform;

-- Console Retry: one failed event back in the queue with a fresh attempt budget, audited. Returns
-- 'retried', 'not_found' or 'not_failed'.
CREATE FUNCTION crm_platform_support_link_retry(p_id uuid, p_admin_email text)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE target support_link_outbox%ROWTYPE;
BEGIN
  SELECT * INTO target FROM support_link_outbox WHERE support_link_outbox.id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF target.status <> 'failed' THEN RETURN 'not_failed'; END IF;
  UPDATE support_link_outbox SET status = 'pending', attempts = 0, last_error = NULL WHERE support_link_outbox.id = p_id;
  INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts, lane_key)
  VALUES ('support.link_deliver', NULL, jsonb_build_object('outboxId', target.id, 'accountId', target.account_id),
    'support-link:' || target.id::text, now(), 8, 'support:' || COALESCE(target.conversation_id, target.account_id)::text)
  ON CONFLICT (dedupe_key) DO UPDATE SET status = 'pending', attempts = 0, run_at = now(), lease_until = NULL,
    lease_token = NULL, last_error = NULL, updated_at = now()
  WHERE jobs.status IN ('done','failed');
  PERFORM crm_platform_audit(p_admin_email, 'support_link.retry', target.account_id, p_id::text, 'Retry a failed support link event',
    jsonb_build_object('kind', target.kind, 'attempts', target.attempts));
  RETURN 'retried';
END $$;
REVOKE ALL ON FUNCTION crm_platform_support_link_retry(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_support_link_retry(uuid, text) TO bodhinox_platform;
