-- Managed AI PR 2: what every AI call cost, and embeddings metered.
--
-- platform_ai_model_prices: list prices per provider, model and kind (chat or embedding) in integer
--   micro-USD per million tokens, each from effective_from on; the row in effect at the time of a call is
--   the latest effective_from <= the call. source says who set it (manual, or the OpenRouter catalogue).
--   No tenant column: FORCE RLS, an owner policy (for the seed and console definers added later), and a
--   read-only worker policy for settleAi (src/lib/ai/pricing.ts). bodhinox_app and bodhinox_platform get
--   nothing: money is platform-only.
--   Seeded with the models in use (prices as of 2026-11-03): Claude Haiku 5.5 direct and through
--   OpenRouter, the OpenRouter free router (free), and OpenAI text-embedding-3-small.
--
-- ai_usage_log gains:
--   key_source       'platform' (a Bodhinox key) or 'workspace' (the workspace's own key); NULL on old rows.
--   cost_micro_usd   what the call cost at the price in effect, NULL when the model had no price. Never
--                    recomputed: prices change, history does not.
--   input_price, output_price   the price used (micro-USD per million tokens), a snapshot; NULL when unknown.
--   source_key, log_seq         the metered source event and the row's place in it, so a replayed event
--                    writes its rows once (unique index built CONCURRENTLY by 20270107000200).
--   mode 'embedding' knowledge indexing and search embeddings (never charged in credits or tokens).
-- The CHECKs are added NOT VALID (no table scan under the lock); 20270107000100 validates them.
--
-- The app role reads ai_usage_log by column from now on: every column except the money and replay
-- columns (cost_micro_usd, input_price, output_price, source_key, log_seq), so no workspace API or the
-- browser data gateway can ever return what a call cost. Reads elsewhere name their columns.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270107000000_ai_usage_cost.
SET LOCAL lock_timeout = '5s';

CREATE TABLE platform_ai_model_prices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL CHECK (provider ~ '^[a-z0-9_]{1,64}$'),
  model text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 200 AND model = lower(btrim(model))),
  kind text NOT NULL CHECK (kind IN ('chat','embedding')),
  input_micro_usd_per_mtok bigint NOT NULL CHECK (input_micro_usd_per_mtok BETWEEN 0 AND 1000000000000),
  output_micro_usd_per_mtok bigint NOT NULL CHECK (output_micro_usd_per_mtok BETWEEN 0 AND 1000000000000),
  effective_from timestamptz NOT NULL,
  source text NOT NULL CHECK (source IN ('manual','openrouter')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, model, kind, effective_from)
);
ALTER TABLE platform_ai_model_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_ai_model_prices FORCE ROW LEVEL SECURITY;
REVOKE ALL ON platform_ai_model_prices FROM PUBLIC;
DO $$ BEGIN
  EXECUTE format('CREATE POLICY platform_ai_model_prices_owner ON platform_ai_model_prices FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;
CREATE POLICY platform_ai_model_prices_worker_read ON platform_ai_model_prices FOR SELECT TO bodhinox_worker USING (true);
GRANT SELECT ON platform_ai_model_prices TO bodhinox_worker;

INSERT INTO platform_ai_model_prices(provider, model, kind, input_micro_usd_per_mtok, output_micro_usd_per_mtok, effective_from, source) VALUES
  ('anthropic',  'claude-haiku-5-5',          'chat',      100000, 500000, '2026-11-03T00:00:00Z', 'manual'),
  ('openrouter', 'anthropic/claude-haiku-5.5', 'chat',      100000, 500000, '2026-11-03T00:00:00Z', 'manual'),
  ('openrouter', 'openrouter/free',           'chat',           0,      0, '2026-11-03T00:00:00Z', 'manual'),
  ('openai',     'text-embedding-3-small',    'embedding',  20000,      0, '2026-11-03T00:00:00Z', 'manual');

ALTER TABLE ai_usage_log ADD COLUMN key_source text;
ALTER TABLE ai_usage_log ADD COLUMN cost_micro_usd bigint;
ALTER TABLE ai_usage_log ADD COLUMN input_price bigint;
ALTER TABLE ai_usage_log ADD COLUMN output_price bigint;
ALTER TABLE ai_usage_log ADD COLUMN source_key text;
ALTER TABLE ai_usage_log ADD COLUMN log_seq smallint;

ALTER TABLE ai_usage_log ADD CONSTRAINT ai_usage_log_key_source_check
  CHECK (key_source IN ('platform','workspace')) NOT VALID;
ALTER TABLE ai_usage_log ADD CONSTRAINT ai_usage_log_cost_check
  CHECK (cost_micro_usd >= 0 AND input_price >= 0 AND output_price >= 0) NOT VALID;
ALTER TABLE ai_usage_log ADD CONSTRAINT ai_usage_log_source_key_check
  CHECK ((source_key IS NULL AND log_seq IS NULL) OR (char_length(source_key) BETWEEN 1 AND 200 AND log_seq BETWEEN 0 AND 999)) NOT VALID;

ALTER TABLE ai_usage_log DROP CONSTRAINT ai_usage_log_mode_check; -- additive-exception: widened to allow embedding; re-added below
ALTER TABLE ai_usage_log ADD CONSTRAINT ai_usage_log_mode_check
  CHECK (mode IN ('auto_reply','draft','summary','suggest','assess','insights','label','translate','embedding')) NOT VALID;

-- Money and replay columns stay server-side: the app role keeps INSERT (its usage_write policy) but
-- reads only these columns.
REVOKE SELECT ON ai_usage_log FROM bodhinox_app; -- additive-exception: narrowed to the column grant below
GRANT SELECT (id, account_id, conversation_id, mode, provider, model, prompt_tokens, completion_tokens, total_tokens, created_at, key_source)
  ON ai_usage_log TO bodhinox_app;
