-- v1.5-d: an allowed message goes with its template. Alone in its file: it briefly blocks writes to message_templates (locked first), and one
-- transaction must never hold locks on two of these tables.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270225100040_ai_agent_assets_template_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE message_templates IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE ai_agent_assets ADD CONSTRAINT ai_agent_assets_template_fkey FOREIGN KEY (account_id, template_id)
  REFERENCES message_templates(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270225100100
COMMIT;
