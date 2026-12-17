-- v1.4-e: validates the checks added NOT VALID in 20270221400000, 20270221400010 and 20270221400020. VALIDATE reads the tables
-- under a lock that no row write waits for, so three tables in one transaction cannot deadlock with the app.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270221400100_marketing_messages_route_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE whatsapp_config VALIDATE CONSTRAINT whatsapp_config_marketing_api_status_check;
ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_send_route_check;
ALTER TABLE messages VALIDATE CONSTRAINT messages_send_route_check;

COMMIT;
