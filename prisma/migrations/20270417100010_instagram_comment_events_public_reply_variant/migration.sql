-- v3.3-a: which of the automation's public reply wordings was chosen for a comment (its place in the list, 0 to 4), so a
-- retry keeps it. Null when none was chosen in turn. Never the text. RLS is already forced on this table and its
-- table-level grants cover the new column. The check is NOT VALID here and validated in 20270417100100. Additive.
-- One busy table per file: holding locks on two in one transaction could deadlock with live traffic.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_comment_events ADD COLUMN public_reply_variant smallint;
ALTER TABLE instagram_comment_events ADD CONSTRAINT instagram_comment_events_public_reply_variant_check
  CHECK (public_reply_variant IS NULL OR public_reply_variant BETWEEN 0 AND 4) NOT VALID;

COMMIT;
