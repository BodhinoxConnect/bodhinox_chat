-- Backlog 186: alerts per web form (read and written only while FORM_ALERTS_ENABLED is "true"). The same three columns as in
-- 20270427120000, but alert_on starts as true: every web form already tells the owners and admins.
-- The table's row-level security and grants cover the columns.
-- Rollback: unset the switch; the columns can stay. If this fails, nothing is applied:
-- prisma migrate resolve --rolled-back 20270427120100_web_form_alerts, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE web_forms
  ADD COLUMN alert_on boolean NOT NULL DEFAULT true,
  ADD COLUMN alert_rating_field text,
  ADD COLUMN alert_rating_max smallint,
  ADD CONSTRAINT web_forms_alert_rating_check CHECK ((alert_rating_field IS NULL) = (alert_rating_max IS NULL)
    AND char_length(alert_rating_field) BETWEEN 1 AND 40 AND alert_rating_max BETWEEN 0 AND 100) NOT VALID; -- validated in 20270427120300
COMMIT;
