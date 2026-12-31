-- v2.3-f: validates what 20270415100100, 100300, 100500 and 100700 added NOT VALID. VALIDATE CONSTRAINT holds SHARE UPDATE EXCLUSIVE, so
-- reads and writes continue.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270415100900_messenger_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE contact_channel_identities VALIDATE CONSTRAINT contact_channel_identities_messenger_page_id_fkey;
ALTER TABLE contact_channel_identities VALIDATE CONSTRAINT contact_channel_identities_channel_check;
ALTER TABLE conversations VALIDATE CONSTRAINT conversations_messenger_page_id_fkey;
ALTER TABLE conversations VALIDATE CONSTRAINT conversations_channel_sender_check;
ALTER TABLE member_channel_grants VALIDATE CONSTRAINT member_channel_grants_messenger_page_id_fkey;
ALTER TABLE member_channel_grants VALIDATE CONSTRAINT member_channel_grants_one_channel;
ALTER TABLE webhook_endpoints VALIDATE CONSTRAINT webhook_endpoints_channels_check;

COMMIT;
