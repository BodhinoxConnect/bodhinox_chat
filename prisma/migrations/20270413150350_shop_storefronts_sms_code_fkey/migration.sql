-- v2.3-c: a shop can name only a template of its own workspace. NOT VALID here, validated in 20270413150400.
-- Both tables are locked first, in the order in which a deleted workspace reaches them and in which a save of the shop does.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413150350_shop_storefronts_sms_code_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';

LOCK TABLE shop_storefronts IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE sms_templates IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE shop_storefronts ADD CONSTRAINT shop_storefronts_otp_sms_template_fkey FOREIGN KEY (account_id, otp_sms_template_id)
  REFERENCES sms_templates(account_id, id) ON DELETE SET NULL (otp_sms_template_id) NOT VALID;

COMMIT;
