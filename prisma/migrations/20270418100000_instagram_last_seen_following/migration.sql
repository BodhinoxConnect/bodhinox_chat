-- v3.3-b: when Instagram last said, in a live profile read, that this person follows the business account (profile.ts).
-- "Ask to follow" with "Remember for 30 days" reads it (IG_FOLLOW_GATE_V2_ENABLED). A stored or refused read never sets it.
--
-- Null for everyone at first: no default, no backfill, no index (read with the person's identity row). Members read it and
-- only the worker writes it, through the table's grants of 20261109100500; row-level security is unchanged. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE contact_channel_identities ADD COLUMN last_seen_following_at timestamptz;

COMMIT;
