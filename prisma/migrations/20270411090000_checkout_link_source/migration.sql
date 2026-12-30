-- Backlog 313 c: where a checkout link came from and when its page was first opened. Both stay empty unless CLICK_DETAILS_ENABLED is
-- "true"; links from before have neither.
--   source     flow, ai, team, order (the pay link of an order made in the chat), quote or shop
--   opened_at  the first load of the link's page in our shop by a person; written once
-- Per customer, like the rest of the row: it goes with the contact (the contact key cascades). No default, so no rewrite. The present
-- rights cover both: the worker role writes, members read. The check is validated in 20270411090100.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270411090000_checkout_link_source, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE storefront_sessions
  ADD COLUMN source text,
  ADD COLUMN opened_at timestamptz,
  ADD CONSTRAINT storefront_sessions_source_check CHECK (source IN ('flow','ai','team','order','quote','shop')) NOT VALID;
COMMIT;
