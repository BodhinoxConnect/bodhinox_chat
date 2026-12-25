-- v3.0-g: the message sound of one member, only used while MESSAGE_SOUND_ENABLED is on.
--
-- member_preferences.sound_enabled: play a sound for new customer messages; NULL = never chosen (off).
-- member_preferences.sound_volume: 0 to 100; NULL = never chosen (70).
-- member_preferences.alert_defaults_applied_at: when the workspace's default alerts for new members were
--   looked at for this member (applied or not). Set once, so they are never applied a second time.
-- Additive: three nullable columns; existing rows read as NULL. The table's RLS policies (members read
--   their workspace, each member writes only their own row) and grants already cover the new columns.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE member_preferences
  ADD COLUMN sound_enabled boolean,
  ADD COLUMN sound_volume smallint
    CONSTRAINT member_preferences_sound_volume_check
    CHECK (sound_volume IS NULL OR sound_volume BETWEEN 0 AND 100),
  ADD COLUMN alert_defaults_applied_at timestamptz;

COMMIT;
