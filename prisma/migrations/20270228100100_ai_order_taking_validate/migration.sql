-- v1.5-g: validate the ai_agents checks 20270228100000 added NOT VALID (the columns are new, so every row is NULL and passes).
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270228100100_ai_order_taking_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_agents VALIDATE CONSTRAINT ai_agents_order_max_minor_check;
ALTER TABLE ai_agents VALIDATE CONSTRAINT ai_agents_sales_followup_text_check;
COMMIT;
