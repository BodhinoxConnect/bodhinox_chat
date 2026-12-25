-- A02 (200, 214, 234): files in a saved reply, and saved replies only their owner may see.
-- files: at most 5 library files ({ id, url, kind, filename, content_type, byte_size }), written by the server from the
-- member's library ids (src/lib/inbox/quick-reply-files.ts). owner_user_id: empty = the whole team, as every reply today.
-- own_or_shared is RESTRICTIVE, so it is ANDed with the workspace policies: another member's private reply does not exist for
-- the app and worker roles, whatever the member's role. It is in force whether or not INBOX_COMPOSER_TOOLS_ENABLED is on.
-- The size check is validated in 20270404100500, the key to account_memberships is in 20270404100100.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270404100000_quick_replies_private_files, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE quick_replies ADD COLUMN files jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE quick_replies ADD COLUMN owner_user_id uuid;
ALTER TABLE quick_replies ADD CONSTRAINT quick_replies_files_check
  CHECK (CASE WHEN jsonb_typeof(files) = 'array' THEN jsonb_array_length(files) <= 5 AND pg_column_size(files) <= 16384 ELSE false END) NOT VALID;
CREATE POLICY own_or_shared ON quick_replies AS RESTRICTIVE FOR ALL TO bodhinox_app, bodhinox_worker -- additive-exception: catalogue change only, on a small table
  USING (owner_user_id IS NULL OR owner_user_id = app_user_id())
  WITH CHECK (owner_user_id IS NULL OR owner_user_id = app_user_id());
COMMIT;
