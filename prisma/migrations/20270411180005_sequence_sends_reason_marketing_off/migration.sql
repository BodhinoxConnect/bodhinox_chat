-- S10b: a sequence step can be skipped because the workspace switched marketing messages off.
-- Superset of the reasons in 20270313400100 plus 'marketing_off', NOT VALID here and validated in the next migration.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411180005_sequence_sends_reason_marketing_off.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE sequence_message_sends DROP CONSTRAINT sequence_message_sends_reason_check; -- additive-exception: re-added below as a superset
ALTER TABLE sequence_message_sends ADD CONSTRAINT sequence_message_sends_reason_check CHECK (reason IS NULL OR reason IN (
  'window_closed','flow_not_live','inactive','no_conversation','unavailable','channel_off','start_failed',
  'outside_window_no_template','template_unavailable','no_content','bot_paused','provider_rejected','outcome_unknown',
  'marketing_limit','marketing_off')) NOT VALID;
COMMIT;
