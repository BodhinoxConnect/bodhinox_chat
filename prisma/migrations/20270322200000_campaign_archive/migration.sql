-- v3.1-c: a member can put a finished campaign or a draft in the archive of the Broadcasts list. NULL = in the normal
-- list. Written only while CAMPAIGN_ORGANISE_ENABLED is on. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts ADD COLUMN archived_at timestamptz;

-- A campaign that is scheduled, sending or paused is never hidden in the archive, whichever path made it live.
CREATE FUNCTION broadcasts_unarchive_live() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.archived_at := NULL;
  RETURN NEW;
END $$;

CREATE TRIGGER broadcasts_unarchive_live BEFORE UPDATE OF status ON broadcasts -- additive-exception: row trigger; lock_timeout bounds the brief SHARE ROW EXCLUSIVE wait
  FOR EACH ROW WHEN (NEW.archived_at IS NOT NULL AND NEW.status IN ('scheduled', 'sending', 'paused'))
  EXECUTE FUNCTION broadcasts_unarchive_live();

COMMIT;
