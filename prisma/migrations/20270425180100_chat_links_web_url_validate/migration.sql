-- Backlog 299: validates the check added NOT VALID in 20270425180000 (web_url is empty on every row). Reads and writes go on.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270425180100_chat_links_web_url_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat_links VALIDATE CONSTRAINT chat_links_web_url_check;

COMMIT;
