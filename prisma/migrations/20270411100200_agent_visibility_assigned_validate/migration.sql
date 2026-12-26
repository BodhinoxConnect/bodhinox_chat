-- v3.2-b: validates the check of 20270411100100 (no lock that blocks reads or writes).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_inbox_settings VALIDATE CONSTRAINT workspace_inbox_settings_agent_visibility_check;

COMMIT;
