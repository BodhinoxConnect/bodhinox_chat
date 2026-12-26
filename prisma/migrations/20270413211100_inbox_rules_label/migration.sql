-- A04 (238): the label a rule adds. Deleting the label deletes its rules. Its own file, because it also locks the labels.
-- Validated in 20270413211300.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413211100_inbox_rules_label, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE inbox_rules ADD CONSTRAINT inbox_rules_label_fkey FOREIGN KEY (account_id, label_id)
  REFERENCES conversation_labels(account_id, id) ON DELETE CASCADE NOT VALID;
COMMIT;
