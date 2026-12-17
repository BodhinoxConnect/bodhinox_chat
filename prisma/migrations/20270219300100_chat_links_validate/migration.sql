-- v1.3-j: validates the keys added NOT VALID in 20270219300010 to 20270219300040 (the tables are new and empty).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat_links VALIDATE CONSTRAINT chat_links_number_fkey;
ALTER TABLE chat_links VALIDATE CONSTRAINT chat_links_tag_fkey;
ALTER TABLE chat_link_attributions VALIDATE CONSTRAINT chat_link_attributions_contact_fkey;
ALTER TABLE chat_link_attributions VALIDATE CONSTRAINT chat_link_attributions_conversation_fkey;

COMMIT;
