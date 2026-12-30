-- Backlog 352: "Also on Instagram" for the payment link reminders (behind INSTAGRAM_PAYMENT_REMINDERS_ENABLED).
-- When an admin turned it on; NULL = off, so workspaces that already use the reminders see no change. Only links made after this
-- moment are reminded about in Instagram chats. The table's grants and policies already cover it. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE payment_nudge_settings ADD COLUMN reminders_instagram_enabled_at timestamptz;
COMMIT;
