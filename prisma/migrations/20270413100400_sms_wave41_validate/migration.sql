-- v2.3-b: validates the checks that 20270413100000 and 20270413100100 added NOT VALID. VALIDATE CONSTRAINT holds SHARE UPDATE
-- EXCLUSIVE, so reads and writes continue during each scan; every existing row passed the narrower checks.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413100400_sms_wave41_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_channel_check;
ALTER TABLE flow_nodes VALIDATE CONSTRAINT flow_nodes_node_type_check;

COMMIT;
