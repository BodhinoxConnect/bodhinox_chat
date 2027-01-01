-- Backlog 179: the flow action "Create ticket" (behind FLOW_TICKET_STEP_ENABLED; the column stays empty while it is off).
--   source_key  what the ticket was opened for, ids only: 'form:<sent form>:<contact>', or 'run:<run>:<step>:<action>' without a form.
--               NULL for every ticket a member opens. Unique per workspace (20270427100300), so nothing opens a second one.
-- The worker may now add tickets, only ones with a source_key, and may set only the columns below; it changes no ticket text.
-- Rollback: unset the switch; the column and the rights can stay. If this fails, nothing is applied:
-- prisma migrate resolve --rolled-back 20270427100000_tickets_source_key, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE tickets
  ADD COLUMN source_key text,
  ADD CONSTRAINT tickets_source_key_check CHECK (char_length(source_key) BETWEEN 1 AND 300) NOT VALID; -- validated in 20270427100400
CREATE POLICY worker_insert ON tickets FOR INSERT TO bodhinox_worker
  WITH CHECK (account_id = app_account_id() AND source_key IS NOT NULL); -- additive-exception: one policy on a small table, short lock
GRANT INSERT (number, subject, description, priority, due_at, assigned_to, team_id, created_by, contact_id, conversation_id, message_id,
  due_alert_at, source_key) ON tickets TO bodhinox_worker;
COMMIT;
