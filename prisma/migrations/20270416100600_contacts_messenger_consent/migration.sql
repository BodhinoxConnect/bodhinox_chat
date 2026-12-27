-- v2.3-g: STOP and START on Messenger, apart from every other channel (as 20261118000400 for Instagram).
--   contacts.messenger_opted_out_at  set by STOP on Messenger; while set, no flow, AI reply or away message there. People can answer.
--   contacts.messenger_opted_in_at   set by START, which clears the opt-out.
-- Nullable columns without a default: no table rewrite. Grants on contacts are table-level and row-level security is unchanged.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270416100600_contacts_messenger_consent.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE contacts ADD COLUMN messenger_opted_out_at timestamptz, ADD COLUMN messenger_opted_in_at timestamptz;

COMMIT;
