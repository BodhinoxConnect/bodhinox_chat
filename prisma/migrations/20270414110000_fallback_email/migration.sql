-- v2.3-e: a backup by email (SEND_FALLBACK_EMAIL_ENABLED, off by default) is a second row of message_fallback_steps. sent_at: when the mail server took it.
-- The wider check replaces the one of 20270414100000 in one transaction, NOT VALID; 20270414110100 validates it. Additive: every row passes both.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270414110000_fallback_email.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE message_fallback_steps ADD COLUMN sent_at timestamptz;
ALTER TABLE message_fallback_steps DROP CONSTRAINT message_fallback_steps_channel_check; -- additive-exception: the next line adds it again, wider
ALTER TABLE message_fallback_steps ADD CONSTRAINT message_fallback_steps_channel_check CHECK (channel IN ('sms', 'email')) NOT VALID;

COMMIT;
