-- v2.3-g: the Messenger AI auto-reply switch of a workspace, next to the WhatsApp, Instagram and website chat ones. Off by default
-- (constant default: no table rewrite); an admin turns it on. Grants are table-level and row-level security (admins write) is unchanged.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270416100300_ai_configs_messenger.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_configs ADD COLUMN messenger_auto_reply_enabled boolean NOT NULL DEFAULT false;

COMMIT;
