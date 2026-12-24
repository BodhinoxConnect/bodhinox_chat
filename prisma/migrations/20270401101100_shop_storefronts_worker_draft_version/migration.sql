-- Store builder: when a planned design goes live, or the one from before comes back, an editor that was open is told so: the worker
-- counts the draft version up too. It still cannot change the draft itself. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
GRANT UPDATE (draft_version) ON shop_storefronts TO bodhinox_worker;
COMMIT;
