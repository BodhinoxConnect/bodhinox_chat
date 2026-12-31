-- Backlog 367: a limit is only for a member of the same workspace, and goes when the member leaves. Alone in its file: it briefly
-- blocks writes to account_memberships, and one transaction must never hold locks on two busy tables.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270426100030_ai_member_limits_member_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_member_limits ADD CONSTRAINT ai_member_limits_member_fkey FOREIGN KEY (account_id, user_id)
  REFERENCES account_memberships(account_id, user_id) ON DELETE CASCADE NOT VALID; -- validated in 20270426100200

COMMIT;
