-- v1.3-i: one closing task per deal and close date, under any number of workers.
CREATE UNIQUE INDEX CONCURRENTLY tasks_deal_closing_key ON tasks (account_id, deal_id, closing_date) WHERE kind = 'deal_closing';
