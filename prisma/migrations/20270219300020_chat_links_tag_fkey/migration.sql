-- v1.3-j: a link adds a tag of the same workspace. Alone in its file: one transaction must never hold locks on two parent tables.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete or merge locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE tags IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE chat_links ADD CONSTRAINT chat_links_tag_fkey FOREIGN KEY (account_id, tag_id)
  REFERENCES tags(account_id, id) ON DELETE SET NULL (tag_id) NOT VALID; -- validated in 20270219300100

COMMIT;
