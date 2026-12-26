-- ca1-d: lets the owner of crm_platform_voice_summary() (20270411211000) read voice_call_events, which has forced row security. Without
-- it the count of swept calls that the phone company settled later is always 0 wherever the owner does not bypass row security. Read
-- only; no other role gains anything. Its own file, because a migration locks at most one existing table.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411211100_voice_call_events_owner.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY voice_call_events_owner ON voice_call_events FOR SELECT TO %I USING (true)', current_user);
  END IF;
END $$; -- additive-exception: catalog-only owner read policy (no rewrite or scan) on a table that is still almost empty

COMMIT;
