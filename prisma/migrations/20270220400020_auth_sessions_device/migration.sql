-- v1.4-p: the address and browser a session was created from; gone with the session. Nullable columns, no
-- table rewrite; the constraints are validated in 20270220400100.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE auth_sessions ADD COLUMN ip inet;
ALTER TABLE auth_sessions ADD COLUMN country text;
ALTER TABLE auth_sessions ADD COLUMN device_id uuid;
ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_country_check CHECK (country ~ '^[A-Z]{2}$') NOT VALID;
ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_device_id_fkey
  FOREIGN KEY (device_id) REFERENCES auth_known_devices(id) ON DELETE SET NULL NOT VALID;

COMMIT;
