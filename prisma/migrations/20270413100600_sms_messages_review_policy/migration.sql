-- v2.3-b: an admin who checked an unclear SMS of a campaign may also record that it was not sent ("reconcile" on the campaign page and Settings >
-- Needs review). Only a campaign's SMS that is still open, and only to 'failed'; admin_mark_sent stays as it is for "it was sent".
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413100600_sms_messages_review_policy.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- additive-exception: one more policy, on a table that only holds SMS; it widens what an admin may do to an unclear campaign SMS
CREATE POLICY admin_mark_not_sent ON sms_messages FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin') AND source = 'campaign' AND status IN ('queued', 'unclear'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND source = 'campaign' AND status = 'failed');

COMMIT;
