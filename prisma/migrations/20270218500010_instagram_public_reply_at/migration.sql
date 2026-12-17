-- igp-b: when a public reply was reserved or sent; counted per hour and per post. Written by the worker, switch on or off.
-- The table already forces RLS. Additive.
-- One table per file: holding locks on two busy tables in one transaction could deadlock with live traffic.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_comment_events ADD COLUMN public_reply_at timestamptz;

COMMIT;
