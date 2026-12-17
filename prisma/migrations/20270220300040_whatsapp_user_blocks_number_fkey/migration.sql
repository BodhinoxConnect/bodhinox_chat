-- spam-a: a block goes with its number. Alone in its file: one transaction must never hold locks on two parent tables.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete or merge locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE whatsapp_config IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE whatsapp_user_blocks ADD CONSTRAINT whatsapp_user_blocks_number_fkey FOREIGN KEY (account_id, whatsapp_config_id)
  REFERENCES whatsapp_config(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270220300100

COMMIT;
