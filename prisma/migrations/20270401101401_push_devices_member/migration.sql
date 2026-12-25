-- Phone push, part 1: a phone goes with its member's place in the workspace (removed, left or account deleted).
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270401101401_push_devices_member, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE push_devices ADD CONSTRAINT push_devices_member_fkey FOREIGN KEY (account_id, user_id)
  REFERENCES account_memberships(account_id, user_id) ON DELETE CASCADE NOT VALID;
COMMIT;
