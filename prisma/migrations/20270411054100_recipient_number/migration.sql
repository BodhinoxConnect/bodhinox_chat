-- Backlog 74: the number this person is sent to from. Fixed when the campaign is made; only "Send the remaining people of this
-- number from ..." changes it, and only for a person nothing was sent to. NULL = the campaign's (broadcasts.whatsapp_config_id).
--
-- No key to whatsapp_config, as reply_message_id has none: it would lock two busy tables, and a number that is gone must hold the
-- campaign, never turn into NULL (another number). Each write checks the number, and every send loads it within the workspace.
-- No index: a pass already reads its campaign's waiting people.
--
-- Additive: a nullable column (no rewrite). If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270411054100_recipient_number.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_recipients ADD COLUMN whatsapp_config_id uuid;

COMMIT;
