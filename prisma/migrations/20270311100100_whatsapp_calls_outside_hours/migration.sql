-- left-a: a call that came in outside the number's calling hours. It is stored as missed straight away and declined at Meta.
-- The app role reads whatsapp_calls through a column grant, so the new column is granted too. The table already forces RLS.
-- The check is NOT VALID here and validated in 20270311100300. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE whatsapp_calls ADD COLUMN outside_hours boolean NOT NULL DEFAULT false;
ALTER TABLE whatsapp_calls ADD CONSTRAINT whatsapp_calls_outside_hours_check
  CHECK (NOT outside_hours OR (direction = 'inbound' AND status = 'missed')) NOT VALID;
GRANT SELECT (outside_hours) ON whatsapp_calls TO bodhinox_app;

COMMIT;
