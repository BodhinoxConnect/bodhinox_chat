-- v1.3-m: how long Meta keeps trying to deliver a template message (TEMPLATE_TTL_ENABLED).
-- NULL = Meta's default; -1 = 30 days (Meta's own value for authentication and utility). The check is the union of
-- every category's range: the category range is checked in the app, because Meta can move a template to another one.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE message_templates ADD COLUMN message_send_ttl_seconds integer;
ALTER TABLE message_templates ADD CONSTRAINT message_templates_send_ttl_check
  CHECK (message_send_ttl_seconds IS NULL OR message_send_ttl_seconds = -1 OR message_send_ttl_seconds BETWEEN 30 AND 2592000) NOT VALID;

COMMIT;
