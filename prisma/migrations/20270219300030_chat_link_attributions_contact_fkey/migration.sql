-- v1.3-j: an attribution goes with its contact. Alone in its file: one transaction must never hold locks on two parent tables.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat_link_attributions ADD CONSTRAINT chat_link_attributions_contact_fkey FOREIGN KEY (account_id, contact_id)
  REFERENCES contacts(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270219300100

COMMIT;
