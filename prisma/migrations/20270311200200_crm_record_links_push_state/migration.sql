-- left-b: what was last sent to a linked CRM record, so that only what changed is sent.
--
-- pushed_hashes  CRM field name -> a short salted hash of the value last sent. Never the value. NULL: nothing remembered yet.
-- push_seq       counts the updates sent. It is part of each update's send key, so a value that changes back and forth is sent every time
--                and no update is ever sent twice.
-- Only the worker writes them; both go with the link (contact or connection deleted). Validated in 20270311200500.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270311200200_crm_record_links_push_state.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE crm_record_links ADD COLUMN pushed_hashes jsonb, ADD COLUMN push_seq integer NOT NULL DEFAULT 0;
ALTER TABLE crm_record_links ADD CONSTRAINT crm_record_links_pushed_hashes_check
  CHECK (pushed_hashes IS NULL OR (jsonb_typeof(pushed_hashes) = 'object' AND octet_length(pushed_hashes::text) <= 4096)) NOT VALID;

COMMIT;
