-- Backlog 186: alerts per WhatsApp form (read and written only while FORM_ALERTS_ENABLED is "true").
--   alert_on            tell the team about every submission. false: nobody is told, as before.
--   alert_rating_field  the question whose number is the rating, and
--   alert_rating_max    the answer from which down the team is told. Both NULL = no such alert.
-- The table's row-level security and grants cover the columns (admins write, members and the worker read).
-- Rollback: unset the switch; the columns can stay. If this fails, nothing is applied:
-- prisma migrate resolve --rolled-back 20270427120000_whatsapp_form_alerts, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE whatsapp_forms
  ADD COLUMN alert_on boolean NOT NULL DEFAULT false,
  ADD COLUMN alert_rating_field text,
  ADD COLUMN alert_rating_max smallint,
  ADD CONSTRAINT whatsapp_forms_alert_rating_check CHECK ((alert_rating_field IS NULL) = (alert_rating_max IS NULL)
    AND char_length(alert_rating_field) BETWEEN 1 AND 40 AND alert_rating_max BETWEEN 0 AND 100) NOT VALID; -- validated in 20270427120300
COMMIT;
