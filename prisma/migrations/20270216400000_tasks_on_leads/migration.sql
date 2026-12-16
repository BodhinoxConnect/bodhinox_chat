-- v1.3-h: tasks on leads, part 1 (behind TASKS_ON_LEADS_ENABLED; the columns stay empty while it is off).
--
-- tasks gains:
--   deal_id, conversation_id, message_id   what the task is about. Composite keys on (account_id, id), so a task can
--                                          never point into another workspace; deleting the record clears only the link.
--                                          message_id always goes with that message's conversation_id; the code keeps
--                                          that (a check would refuse deleting a conversation, which clears them in turn).
--   note                                   staff text, never logged.
--   remind_at, reminded_at                 when to remind, and when the worker did (once per remind_at).
-- The app sets note and remind_at and clears reminded_at when the time changes; links are fixed after the insert (no
-- UPDATE grant). The worker stamps reminded_at and, when a customer's data is erased, clears the note and deletes the
-- tasks of that customer's chats. Kind 'deal_closing' is for part 2 (v1.3-i).
-- crm_due_task_reminder_accounts() lists the workspaces with a due reminder for the worker's schedule (ids only).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE tasks
  ADD COLUMN deal_id uuid,
  ADD COLUMN conversation_id uuid,
  ADD COLUMN message_id uuid,
  ADD COLUMN note text,
  ADD COLUMN remind_at timestamptz,
  ADD COLUMN reminded_at timestamptz;

ALTER TABLE tasks ADD CONSTRAINT tasks_note_check CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 2000) NOT VALID;
ALTER TABLE tasks DROP CONSTRAINT tasks_kind_check; -- additive-exception: replaced in the next statement by a superset check
ALTER TABLE tasks ADD CONSTRAINT tasks_kind_check
  CHECK (kind IN ('next_step','rebook','manual','meeting_sync','meeting_outcome','deal_closing')) NOT VALID;

ALTER TABLE tasks ADD CONSTRAINT tasks_deal_fkey FOREIGN KEY (account_id, deal_id)
  REFERENCES deals(account_id, id) ON DELETE SET NULL (deal_id) NOT VALID;
ALTER TABLE tasks ADD CONSTRAINT tasks_conversation_fkey FOREIGN KEY (account_id, conversation_id)
  REFERENCES conversations(account_id, id) ON DELETE SET NULL (conversation_id) NOT VALID;
ALTER TABLE tasks ADD CONSTRAINT tasks_message_fkey FOREIGN KEY (account_id, message_id)
  REFERENCES messages(account_id, id) ON DELETE SET NULL (message_id) NOT VALID;

CREATE FUNCTION crm_due_task_reminder_accounts()
RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT DISTINCT t.account_id FROM tasks t
  WHERE t.status = 'open' AND t.reminded_at IS NULL AND t.remind_at <= now()
  ORDER BY t.account_id
  LIMIT 5000
$$;
REVOKE ALL ON FUNCTION crm_due_task_reminder_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_due_task_reminder_accounts() TO bodhinox_worker;

GRANT UPDATE (note, remind_at, reminded_at) ON tasks TO bodhinox_app;
GRANT UPDATE (reminded_at, note), DELETE ON tasks TO bodhinox_worker;

COMMIT;
