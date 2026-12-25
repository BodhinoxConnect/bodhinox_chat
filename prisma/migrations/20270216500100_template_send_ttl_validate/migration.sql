-- v1.3-m: validates the check added NOT VALID in 20270216500000_template_send_ttl (reads the table, writes do not wait).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE message_templates VALIDATE CONSTRAINT message_templates_send_ttl_check;

COMMIT;
