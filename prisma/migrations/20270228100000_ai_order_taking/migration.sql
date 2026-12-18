-- v1.5-g: the AI sales agent takes the order. Per agent, the largest cart it may turn into an order with a Razorpay payment
-- link (store currency, minor units; NULL = never, the default) and the owner's one follow-up text (NULL = no follow-up).
-- Used only while AI_ORDER_TAKING_ENABLED (with AI_SELLING_ENABLED and AI_RICH_REPLIES_ENABLED) is "true". Nullable columns
-- with no default, so no table rewrite. The checks are added NOT VALID and validated in 20270228100100.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270228100000_ai_order_taking, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_agents ADD COLUMN order_max_minor bigint, ADD COLUMN sales_followup_text text;
ALTER TABLE ai_agents ADD CONSTRAINT ai_agents_order_max_minor_check
  CHECK (order_max_minor IS NULL OR (order_max_minor > 0 AND order_max_minor <= 1000000000000)) NOT VALID;
ALTER TABLE ai_agents ADD CONSTRAINT ai_agents_sales_followup_text_check
  CHECK (sales_followup_text IS NULL OR char_length(sales_followup_text) BETWEEN 1 AND 300) NOT VALID;
COMMIT;
