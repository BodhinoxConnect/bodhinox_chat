-- v1.3-j: a link opens a number of the same workspace. Alone in its file: one transaction must never hold locks on two parent tables.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete or merge locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE whatsapp_config IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE chat_links ADD CONSTRAINT chat_links_number_fkey FOREIGN KEY (account_id, whatsapp_config_id)
  REFERENCES whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id) NOT VALID; -- validated in 20270219300100

COMMIT;
