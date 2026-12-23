-- v2.2-g: two small additions to the (still empty) Google Calendar tables.
--   own_delete      every member may remove their own connection, also one who connected as an agent and is now a viewer.
--   warned_version  the appointment version whose "Google could not be read" warning was given, so a repeated job never opens
--                   a task that staff closed.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270318100600_google_calendar_own_delete, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE POLICY own_delete ON calendar_connections FOR DELETE TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id()); -- additive-exception: the table is new in 20270318100000 of the same release, so it is empty and nothing writes to it yet
ALTER TABLE appointment_calendar_events ADD COLUMN warned_version integer;
COMMIT;
