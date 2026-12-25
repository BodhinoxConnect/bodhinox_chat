-- A01: a member's mutes and unread marks go when the member leaves the workspace. Alone in its file: it briefly blocks writes to account_memberships,
-- and one transaction must never hold locks on two busy tables.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE conversation_member_state ADD CONSTRAINT conversation_member_state_member_fkey FOREIGN KEY (account_id, user_id)
  REFERENCES account_memberships(account_id, user_id) ON DELETE CASCADE NOT VALID; -- validated in 20270402100200

COMMIT;
