-- Backlog 315: a line belongs to a membership of the same workspace. Whoever leaves the workspace takes their lines with them; a
-- deleted workspace removes its memberships and so these lines (no key of its own to accounts: one check less per line).
-- Alone in its file: it briefly locks account_memberships. Validated in 20270411060300.
-- If this fails (lock timeout): prisma migrate resolve --rolled-back 20270411060100_presence_spans_member_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE member_presence_spans ADD CONSTRAINT member_presence_spans_member_fkey
  FOREIGN KEY (account_id, user_id) REFERENCES account_memberships (account_id, user_id) ON DELETE CASCADE NOT VALID;
COMMIT;
