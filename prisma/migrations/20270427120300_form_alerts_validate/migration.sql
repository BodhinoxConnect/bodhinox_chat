-- Backlog 186: validates the checks added in 20270427120000 to 20270427120200. Small tables; reads and writes go on meanwhile.
-- If this fails: prisma migrate resolve --rolled-back 20270427120300_form_alerts_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE whatsapp_forms VALIDATE CONSTRAINT whatsapp_forms_alert_rating_check;
ALTER TABLE web_forms VALIDATE CONSTRAINT web_forms_alert_rating_check;
ALTER TABLE commerce_settings VALIDATE CONSTRAINT commerce_settings_low_review_alert_check;
COMMIT;
