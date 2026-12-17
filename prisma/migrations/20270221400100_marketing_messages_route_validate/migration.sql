-- v1.4-e: validates the checks added NOT VALID in 20270221400000 (reads the tables, writes do not wait).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270221400100_marketing_messages_route_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE whatsapp_config VALIDATE CONSTRAINT whatsapp_config_marketing_api_status_check;
ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_send_route_check;
ALTER TABLE messages VALIDATE CONSTRAINT messages_send_route_check;

COMMIT;
