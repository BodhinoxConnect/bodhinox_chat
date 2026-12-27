-- v2.3-f: a Messenger sender is a channel identity of a contact, known only by (Page, Page-scoped id): external_id holds the
-- Page-scoped id. The Instagram columns stay empty for it, and the check says which account column goes with which channel.
-- The app role keeps its column grant (contact_id, updated_at): staff move an identity, nobody rewrites it.
-- The new check accepts every row the old one did (all are 'instagram' with an account). Validated in 20270415100900.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270415100100_contact_identities_messenger.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE contact_channel_identities ALTER COLUMN instagram_account_id DROP NOT NULL;
ALTER TABLE contact_channel_identities ADD COLUMN messenger_page_id uuid;
ALTER TABLE contact_channel_identities ADD CONSTRAINT contact_channel_identities_messenger_page_id_fkey
  FOREIGN KEY (account_id, messenger_page_id) REFERENCES messenger_pages(account_id, id) NOT VALID;
ALTER TABLE contact_channel_identities DROP CONSTRAINT contact_channel_identities_channel_check; -- additive-exception: re-added below in the same transaction as a superset (adds 'messenger')
ALTER TABLE contact_channel_identities ADD CONSTRAINT contact_channel_identities_channel_check CHECK (
  (channel = 'instagram' AND instagram_account_id IS NOT NULL AND messenger_page_id IS NULL)
  OR (channel = 'messenger' AND messenger_page_id IS NOT NULL AND instagram_account_id IS NULL)) NOT VALID;

COMMIT;
