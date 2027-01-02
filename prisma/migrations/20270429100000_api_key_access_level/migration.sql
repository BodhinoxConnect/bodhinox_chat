-- Backlog 290 (API_KEY_ACCESS_LEVELS_ENABLED, off by default): what an API key may do at most, whatever its scopes say.
-- NULL = no level: the scopes alone decide, as for every key made before this. Additive: one nullable column, no table rewrite;
-- its check is validated in 20270429100100.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE api_keys ADD COLUMN access_level text;
ALTER TABLE api_keys ADD CONSTRAINT api_keys_access_level_check CHECK (access_level IN ('read','prepare','send')) NOT VALID;
COMMIT;
