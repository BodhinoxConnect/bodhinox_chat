-- v2.3-b: next_send_at is the earliest time the next bulk SMS of this connection may go out (src/lib/sms/pacing.ts, the method of
-- whatsapp_send_pacing). Every campaign pass takes its slot with one UPDATE, so all workers together stay below the provider's calls per
-- minute. A time only. The app role gets no grant on it. Nullable, no backfill, metadata only.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413100500_sms_connections_pacing.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE sms_connections ADD COLUMN next_send_at timestamptz;

COMMIT;
