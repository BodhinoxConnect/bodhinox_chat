-- v1.3-h: the tasks of a message, and deleting a message without scanning tasks.
CREATE INDEX CONCURRENTLY tasks_message_idx ON tasks (account_id, message_id) WHERE message_id IS NOT NULL;
