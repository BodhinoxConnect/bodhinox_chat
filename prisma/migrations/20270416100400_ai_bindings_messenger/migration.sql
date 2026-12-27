-- v2.3-g: whether one AI agent answers on one Facebook Page (ai_agent_account_bindings, 20270114000000). The composite key keeps the
-- Page in the row's own workspace, as the one on the agent does; the row goes with the Page. No row is written here.
-- Both checks accept every row the old ones did (messenger_page_id is NULL there). Validated in 20270416100900.
-- The foreign key locks two tables in use, in the order a deleted workspace reaches them: the bindings, then the Pages. The first
-- LOCK repeats the stronger lock ALTER TABLE already took, so nothing is upgraded while a request waits.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270416100400_ai_bindings_messenger.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_agent_account_bindings ADD COLUMN messenger_page_id uuid;
ALTER TABLE ai_agent_account_bindings DROP CONSTRAINT ai_agent_account_bindings_channel_check; -- additive-exception: re-added below in the same transaction as a superset (adds 'messenger')
ALTER TABLE ai_agent_account_bindings ADD CONSTRAINT ai_agent_account_bindings_channel_check
  CHECK (channel IN ('whatsapp','instagram','messenger')) NOT VALID;
ALTER TABLE ai_agent_account_bindings DROP CONSTRAINT ai_agent_account_bindings_target_check; -- additive-exception: re-added below in the same transaction as a superset (adds 'messenger')
ALTER TABLE ai_agent_account_bindings ADD CONSTRAINT ai_agent_account_bindings_target_check CHECK (
  (channel = 'whatsapp' AND whatsapp_config_id IS NOT NULL AND instagram_account_id IS NULL AND messenger_page_id IS NULL)
  OR (channel = 'instagram' AND instagram_account_id IS NOT NULL AND whatsapp_config_id IS NULL AND messenger_page_id IS NULL)
  OR (channel = 'messenger' AND messenger_page_id IS NOT NULL AND whatsapp_config_id IS NULL AND instagram_account_id IS NULL)) NOT VALID;

LOCK TABLE ai_agent_account_bindings IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE messenger_pages IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE ai_agent_account_bindings ADD CONSTRAINT ai_agent_account_bindings_messenger_fkey
  FOREIGN KEY (account_id, messenger_page_id) REFERENCES messenger_pages(account_id, id) ON DELETE CASCADE NOT VALID;

COMMIT;
