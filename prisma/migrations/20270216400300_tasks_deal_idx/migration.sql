-- v1.3-h: the tasks of a deal, and deleting a deal without scanning tasks.
CREATE INDEX CONCURRENTLY tasks_deal_idx ON tasks (account_id, deal_id) WHERE deal_id IS NOT NULL;
