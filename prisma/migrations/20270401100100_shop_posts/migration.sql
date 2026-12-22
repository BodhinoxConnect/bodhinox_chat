-- Store builder: the shop's own articles (/blog). New table only, additive.
-- body is the builder's marked text; image is a reference as in the design (media:<id> or an https address).
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE shop_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(slug) <= 80),
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 160),
  excerpt text CHECK (excerpt IS NULL OR char_length(excerpt) <= 400),
  body text NOT NULL DEFAULT '' CHECK (char_length(body) <= 30000),
  image text CHECK (image IS NULL OR (image ~ '^(media:[0-9a-f-]{36}|https://.+)$' AND char_length(image) <= 2048)),
  image_alt text CHECK (image_alt IS NULL OR char_length(image_alt) <= 200),
  author text CHECK (author IS NULL OR char_length(btrim(author)) BETWEEN 1 AND 80),
  tags text[] NOT NULL DEFAULT '{}' CHECK (cardinality(tags) <= 10),
  product_ids uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(product_ids) <= 12),
  -- Live when published_at has come; NULL is a draft.
  published_at timestamptz,
  seo_title text CHECK (seo_title IS NULL OR char_length(btrim(seo_title)) BETWEEN 1 AND 70),
  seo_description text CHECK (seo_description IS NULL OR char_length(btrim(seo_description)) BETWEEN 1 AND 160),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, slug)
);
CREATE INDEX shop_posts_live_idx ON shop_posts (account_id, published_at DESC, id) WHERE published_at IS NOT NULL;
CREATE INDEX shop_posts_list_idx ON shop_posts (account_id, updated_at DESC);
CREATE TRIGGER set_updated_at BEFORE UPDATE ON shop_posts FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
ALTER TABLE shop_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_posts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON shop_posts FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY tenant_write ON shop_posts FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
REVOKE ALL ON shop_posts FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON shop_posts TO bodhinox_app;
GRANT SELECT ON shop_posts TO bodhinox_worker;
GRANT UPDATE (slug, title, excerpt, body, image, image_alt, author, tags, product_ids, published_at, seo_title, seo_description, version, updated_at)
  ON shop_posts TO bodhinox_app;

COMMIT;
