-- Validates the check added NOT VALID in 20270412130000 (a wider list, so every existing row passes and this only reads). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE flow_nodes VALIDATE CONSTRAINT flow_nodes_node_type_check;
COMMIT;
