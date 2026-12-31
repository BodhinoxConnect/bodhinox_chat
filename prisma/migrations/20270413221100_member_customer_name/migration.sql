-- A03 (235): the name customers see for this member, 1 to 40 characters; NULL = the first word of the profile name.
-- src/lib/inbox/customer-name.ts has the full rule and checks it on every read and write; the check here keeps out what would
-- break the message (WhatsApp formatting signs, digits, control characters). Validated in 20270413221300. The table's policies
-- (a member writes only their own row) and grants cover it.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413221100_member_customer_name, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE member_preferences ADD COLUMN customer_name text;
ALTER TABLE member_preferences ADD CONSTRAINT member_preferences_customer_name_check
  CHECK (customer_name IS NULL OR (char_length(customer_name) BETWEEN 1 AND 40 AND customer_name !~ '[*_~[:cntrl:][:digit:]]')) NOT VALID;
COMMIT;
