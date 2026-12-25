-- v1.3-g: ai_rewrite_prompts.updated_by points at the member who last saved the prompt. Alone in its file: one transaction
-- must never hold locks on two parent tables.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_rewrite_prompts ADD CONSTRAINT ai_rewrite_prompts_updated_by_fkey FOREIGN KEY (updated_by)
  REFERENCES auth_users(id) ON DELETE SET NULL NOT VALID; -- validated in 20270218100100

COMMIT;
