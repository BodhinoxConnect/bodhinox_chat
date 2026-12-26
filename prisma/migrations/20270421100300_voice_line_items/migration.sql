-- ca3-b: three more kinds of staff item in billing_reconciliation_items: a number that must be given back at the phone company (line_left),
-- one that was not paid for a long time (line_rent_unpaid), and one that is not where it should be (line_provider_mismatch).
-- The check is a superset, validated in 20270421100400.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421100300_voice_line_items.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE billing_reconciliation_items DROP CONSTRAINT billing_reconciliation_items_kind_check; -- additive-exception: replaced below by a superset
ALTER TABLE billing_reconciliation_items ADD CONSTRAINT billing_reconciliation_items_kind_check
  CHECK (kind IN ('event_error','intent_unknown','invoice_unissued','state_mismatch','shared_razorpay_key','wallet_mismatch','wallet_left',
    'topup_amount','topup_second_payment','topup_unknown','topup_not_credited','topup_refund_unrecorded','topup_dispute',
    'line_left','line_rent_unpaid','line_provider_mismatch')) NOT VALID;
COMMIT;
