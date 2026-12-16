-- v1.3-h: the tasks of a conversation, and deleting a conversation without scanning tasks.
CREATE INDEX CONCURRENTLY tasks_conversation_idx ON tasks (account_id, conversation_id) WHERE conversation_id IS NOT NULL;
