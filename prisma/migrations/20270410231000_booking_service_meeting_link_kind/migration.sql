-- Backlog 330 c: how an online service gets its meeting link. Additive.
--   'auto' = as before (the service's own link, or Zoom). 'google_meet' = a Google Meet link on the practitioner's calendar
--   event. Read only while GOOGLE_MEET_LINKS_ENABLED is on. Admins write it (column grant, existing policy).
-- 20270410231300 validates the check.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270410231000_booking_service_meeting_link_kind.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE appointment_services ADD COLUMN meeting_link_kind text NOT NULL DEFAULT 'auto';
ALTER TABLE appointment_services ADD CONSTRAINT appointment_services_meeting_link_kind_check
  CHECK (meeting_link_kind IN ('auto','google_meet')) NOT VALID;
GRANT UPDATE (meeting_link_kind) ON appointment_services TO bodhinox_app;
COMMIT;
