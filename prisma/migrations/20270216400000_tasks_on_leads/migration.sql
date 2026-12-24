-- v1.3-h: tasks on leads, part 1 (behind TASKS_ON_LEADS_ENABLED; the columns stay empty while it is off).
--
-- tasks gains:
--   deal_id, conversation_id, message_id   what the task is about. Composite keys on (account_id, id), so a task can
--                                          never point into another workspace; deleting the record clears only the link.
--                                          message_id always goes with that message's conversation_id; the code keeps
--                                          that (a check would refuse deleting a conversation, which clears them in turn).
--   note                                   staff text, never logged.
--   remind_at, reminded_at                 when to remind, and when the worker did (once per remind_at).
--   about_chat                             true for a task made about a chat, and still true after that chat is deleted:
--                                          then only the assignee, the creator, owners and admins see it. The check keeps
--                                          it true whenever conversation_id is set.
-- The app sets note and remind_at and clears reminded_at when the time changes; links and about_chat are fixed after the
-- insert (no UPDATE grant). The worker stamps reminded_at. When a customer's data is erased the worker deletes the tasks
-- about that contact, their chats and their deals, and clears the note of their appointments' tasks, which stay.
-- Kind 'deal_closing' is for part 2 (v1.3-i).
-- crm_due_task_reminder_accounts() lists the workspaces with a due reminder for the worker's schedule (ids only).
-- The keys to deals, conversations and messages come in the next three files, one each, because adding a key locks the
-- table it points at: locks on two of them in one transaction could deadlock with live traffic.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE tasks
  ADD COLUMN deal_id uuid,
  ADD COLUMN conversation_id uuid,
  ADD COLUMN message_id uuid,
  ADD COLUMN note text,
  ADD COLUMN remind_at timestamptz,
  ADD COLUMN reminded_at timestamptz,
  ADD COLUMN about_chat boolean NOT NULL DEFAULT false;

ALTER TABLE tasks ADD CONSTRAINT tasks_note_check CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 2000) NOT VALID;
ALTER TABLE tasks DROP CONSTRAINT tasks_kind_check; -- additive-exception: replaced in the next statement by a superset check
ALTER TABLE tasks ADD CONSTRAINT tasks_kind_check
  CHECK (kind IN ('next_step','rebook','manual','meeting_sync','meeting_outcome','deal_closing')) NOT VALID;
ALTER TABLE tasks ADD CONSTRAINT tasks_about_chat_check CHECK (conversation_id IS NULL OR about_chat) NOT VALID;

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
