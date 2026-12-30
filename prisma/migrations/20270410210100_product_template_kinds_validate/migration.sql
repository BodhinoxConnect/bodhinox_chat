-- Backlog 75: validates the check 20270410210000 added NOT VALID (a lighter lock, so reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE message_templates VALIDATE CONSTRAINT message_templates_template_kind_check;
COMMIT;
