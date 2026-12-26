-- v2.3-b: the triggers that keep, restore and forget an SMS opt-out by number (functions and table: 20270413100700). Alone in its file: only
-- contacts is locked. A contact without an SMS opt-out costs one lookup by primary key when it is created or its number is written.
-- One gap is accepted: a contact created in the very moment in which the deletion of the same number is not committed yet does not see the stop.
-- Rollback: DROP TRIGGER for the four; the table and the functions can stay.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413100800_contacts_sms_opt_out_triggers.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TRIGGER contacts_sms_opt_out_restore BEFORE INSERT OR UPDATE OF phone ON contacts -- additive-exception: brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); one lookup by primary key per row
  FOR EACH ROW WHEN (NEW.phone <> '') EXECUTE FUNCTION restore_sms_opt_out();
CREATE TRIGGER contacts_sms_opt_out_keep AFTER DELETE ON contacts -- additive-exception: brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); runs only for an opted-out contact
  FOR EACH ROW WHEN (OLD.sms_opted_out_at IS NOT NULL AND OLD.phone_normalized <> '') EXECUTE FUNCTION keep_sms_opt_out();
CREATE TRIGGER contacts_sms_opt_out_keep_number AFTER UPDATE OF phone ON contacts -- additive-exception: brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); runs only for an opted-out contact whose number changes
  FOR EACH ROW WHEN (OLD.sms_opted_out_at IS NOT NULL AND OLD.phone_normalized <> '' AND OLD.phone_normalized <> NEW.phone_normalized) EXECUTE FUNCTION keep_sms_opt_out();
CREATE TRIGGER contacts_sms_opt_out_forget AFTER UPDATE OF sms_opted_out_at ON contacts -- additive-exception: brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); runs only when an opt-out is cleared
  FOR EACH ROW WHEN (OLD.sms_opted_out_at IS NOT NULL AND NEW.sms_opted_out_at IS NULL) EXECUTE FUNCTION forget_sms_opt_out();

COMMIT;
