-- v1.3-k: a tracked chat link can give its chats to one member or one team.
--
-- chat_links.assign_to: {"mode":"member","user_id":...} or {"mode":"team","team_id":...} (the shape of a routing rule),
--   NULL = the link assigns nothing. assign_mode: 'if_unassigned' keeps an owner and lets the bots go first; 'always' takes
--   the chat. Admins only, through the table's own policy. round_robin_last_user_id is the team's turn; only the worker moves it.
-- chat_link_attributions.assign_handled_at and assigned_user_id: the worker sets both once, with the assignment, so a
--   repeated job never assigns twice. No keys to members or teams: one that is gone must not block or delete a link, and
--   the code checks them when a link is saved and again when it assigns.
--
-- Additive, constant default (no rewrite); inert while CHAT_SOURCE_TRACKING_ENABLED is off. If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270220300000_chat_link_assignment.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat_links
  ADD COLUMN assign_to jsonb,
  ADD COLUMN assign_mode text NOT NULL DEFAULT 'if_unassigned',
  ADD COLUMN round_robin_last_user_id uuid;
-- IS TRUE: an object without a mode must fail, not pass as unknown.
ALTER TABLE chat_links ADD CONSTRAINT chat_links_assign_to_check CHECK (assign_to IS NULL OR (jsonb_typeof(assign_to) = 'object' AND (
  (assign_to->>'mode' = 'member' AND (assign_to->>'user_id') IS NOT NULL) OR
  (assign_to->>'mode' = 'team' AND (assign_to->>'team_id') IS NOT NULL))) IS TRUE) NOT VALID;
ALTER TABLE chat_links ADD CONSTRAINT chat_links_assign_mode_check CHECK (assign_mode IN ('if_unassigned','always')) NOT VALID;
ALTER TABLE chat_link_attributions
  ADD COLUMN assign_handled_at timestamptz,
  ADD COLUMN assigned_user_id uuid;

GRANT UPDATE (assign_to, assign_mode) ON chat_links TO bodhinox_app;
GRANT UPDATE (round_robin_last_user_id) ON chat_links TO bodhinox_worker;
CREATE POLICY worker_cursor ON chat_links FOR UPDATE TO bodhinox_worker -- additive-exception: a small settings table, brief lock under the 5s lock_timeout
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- The table's worker policy (FOR ALL) already limits these to the workspace.
GRANT UPDATE (assign_handled_at, assigned_user_id) ON chat_link_attributions TO bodhinox_worker;

COMMIT;
