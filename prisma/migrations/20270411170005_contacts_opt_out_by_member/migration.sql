-- S7a: the time of an opt-out a member recorded while every server already writes a later STOP as the customer's own. An
-- opt-in for many contacts clears an opt-out only when this equals opted_out_at. No back-fill: a STOP that came after an
-- older opt-out may have left no trace, so those stay.
-- Additive. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411170005_contacts_opt_out_by_member.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE contacts ADD COLUMN opt_out_by_member_at timestamptz;
COMMIT;
