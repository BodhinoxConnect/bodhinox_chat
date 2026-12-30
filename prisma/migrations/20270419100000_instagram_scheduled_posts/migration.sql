-- v3.3-d: pictures, carousels, reels and stories an admin makes here and publishes to Instagram now or at a chosen time.
-- The row is the queue: it exists before the browser is told "scheduled", and the worker publishes it once through
-- dispatchOnce with the key ig-post:<id>:<publish_attempt>, so an unclear answer is shown for review and never sent again.
--
--   status   draft -> scheduled -> preparing (Meta's container is being made; not public) -> publishing -> published | failed
--            | needs_look (unclear, or more than 60 minutes late). cancelled: before publishing only. needs_look is settled by
--            an admin: published, or scheduled again (a new attempt).
--   version  goes up with every change of the content; the guard then drops Meta's container, which holds the old content.
--   files    instagram_scheduled_post_media. post_id is empty from the upload until a post uses the file. The object key comes
--            from the two ids only; the bytes also have a media_objects row (bucket instagram-posts) for the plan's storage.
-- Members read. Admins insert and change the content columns while a post is draft, scheduled or preparing (column grants);
-- the worker writes the rest. Captions are never logged. Additive: new, empty tables. Nothing writes them while
-- IG_PUBLISHING_ENABLED is off.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270419100000_instagram_scheduled_posts.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE instagram_scheduled_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  instagram_account_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('picture','carousel','reel','story')),
  caption text CHECK (char_length(caption) <= 2200),
  -- Reels only: also show it in the feed.
  share_to_feed boolean NOT NULL DEFAULT true,
  scheduled_at timestamptz,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','scheduled','preparing','publishing','published','failed','needs_look','cancelled')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  publish_attempt integer NOT NULL DEFAULT 0 CHECK (publish_attempt >= 0),
  container_id text CHECK (container_id ~ '^\d{1,32}$'),
  container_created_at timestamptz,
  publish_started_at timestamptz,
  published_at timestamptz,
  media_id text CHECK (media_id ~ '^\d{1,32}$'),
  permalink text CHECK (char_length(permalink) <= 2048 AND permalink ~ '^https://(www\.)?instagram\.com/'),
  -- A machine reason only (limit_reached, container_error, missed_time, ...), never Meta's text.
  reason_code text CHECK (reason_code ~ '^[a-z0-9_]{1,64}$'),
  claimed_at timestamptz,
  created_by_user_id uuid REFERENCES auth_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT instagram_scheduled_posts_story_caption_check CHECK (kind <> 'story' OR caption IS NULL),
  CONSTRAINT instagram_scheduled_posts_time_check CHECK (status NOT IN ('scheduled','preparing','publishing') OR scheduled_at IS NOT NULL),
  CONSTRAINT instagram_scheduled_posts_container_check CHECK ((container_id IS NULL) = (container_created_at IS NULL)),
  CONSTRAINT instagram_scheduled_posts_publishing_check CHECK (status <> 'publishing' OR (publish_started_at IS NOT NULL AND container_id IS NOT NULL)),
  -- media_id may stay unknown: Instagram can say "published" without telling which post it is.
  CONSTRAINT instagram_scheduled_posts_published_check CHECK (status <> 'published' OR published_at IS NOT NULL),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, instagram_account_id) REFERENCES instagram_accounts(account_id, id) ON DELETE CASCADE
);
CREATE INDEX instagram_scheduled_posts_due_idx ON instagram_scheduled_posts (scheduled_at) WHERE status IN ('scheduled','preparing','publishing');
CREATE INDEX instagram_scheduled_posts_list_idx ON instagram_scheduled_posts (account_id, scheduled_at);
CREATE UNIQUE INDEX instagram_scheduled_posts_media_id_key ON instagram_scheduled_posts (account_id, media_id) WHERE media_id IS NOT NULL;

CREATE TABLE instagram_scheduled_post_media (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  post_id uuid,
  uploaded_by uuid REFERENCES auth_users(id) ON DELETE SET NULL,
  position smallint CHECK (position BETWEEN 0 AND 9),
  media_kind text NOT NULL CHECK (media_kind IN ('picture','video')),
  object_key text NOT NULL,
  content_type text NOT NULL CHECK (content_type IN ('image/jpeg','video/mp4','video/quicktime')),
  byte_size bigint NOT NULL CHECK (byte_size BETWEEN 1 AND 104857600),
  width integer CHECK (width BETWEEN 1 AND 20000),
  height integer CHECK (height BETWEEN 1 AND 20000),
  duration_ms integer CHECK (duration_ms BETWEEN 0 AND 86400000),
  alt_text text CHECK (char_length(alt_text) BETWEEN 1 AND 1000),
  -- The container of one carousel item (Meta keeps it 24 hours).
  container_id text CHECK (container_id ~ '^\d{1,32}$'),
  container_created_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- The key comes from the ids, so a row can never name another workspace's file.
  CONSTRAINT instagram_scheduled_post_media_key_check CHECK (object_key = 'account-' || account_id::text || '/posts/' || id::text),
  CONSTRAINT instagram_scheduled_post_media_kind_check CHECK ((media_kind = 'picture') = (content_type = 'image/jpeg')),
  CONSTRAINT instagram_scheduled_post_media_alt_check CHECK (alt_text IS NULL OR media_kind = 'picture'),
  CONSTRAINT instagram_scheduled_post_media_used_check CHECK ((post_id IS NULL) = (position IS NULL)),
  CONSTRAINT instagram_scheduled_post_media_container_check CHECK ((container_id IS NULL) = (container_created_at IS NULL)),
  UNIQUE (account_id, id),
  -- Checked at commit, so files can change places in one transaction.
  CONSTRAINT instagram_scheduled_post_media_position_key UNIQUE (account_id, post_id, position) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (account_id, post_id) REFERENCES instagram_scheduled_posts(account_id, id) ON DELETE CASCADE
);
CREATE INDEX instagram_scheduled_post_media_unused_idx ON instagram_scheduled_post_media (account_id, created_at) WHERE post_id IS NULL;

ALTER TABLE instagram_scheduled_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE instagram_scheduled_posts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON instagram_scheduled_posts FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY admin_insert ON instagram_scheduled_posts FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND created_by_user_id = app_user_id()
    AND status IN ('draft','scheduled'));
-- A change of a post being prepared puts it back to scheduled, so the worker prepares the new content.
CREATE POLICY admin_update ON instagram_scheduled_posts FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin') AND status IN ('draft','scheduled','preparing'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND status IN ('draft','scheduled','cancelled'));
CREATE POLICY worker_write ON instagram_scheduled_posts FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON instagram_scheduled_posts TO bodhinox_app;
GRANT INSERT (account_id, instagram_account_id, kind, caption, share_to_feed, scheduled_at, status, created_by_user_id)
  ON instagram_scheduled_posts TO bodhinox_app;
GRANT UPDATE (instagram_account_id, kind, caption, share_to_feed, scheduled_at, status, version)
  ON instagram_scheduled_posts TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON instagram_scheduled_posts TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON instagram_scheduled_posts FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE instagram_scheduled_post_media ENABLE ROW LEVEL SECURITY;
ALTER TABLE instagram_scheduled_post_media FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON instagram_scheduled_post_media FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY admin_insert ON instagram_scheduled_post_media FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND uploaded_by = app_user_id() AND post_id IS NULL);
CREATE POLICY admin_update ON instagram_scheduled_post_media FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin') AND (post_id IS NULL OR EXISTS (
    SELECT 1 FROM instagram_scheduled_posts p WHERE p.account_id = instagram_scheduled_post_media.account_id
      AND p.id = instagram_scheduled_post_media.post_id AND p.status IN ('draft','scheduled','preparing'))))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND (post_id IS NULL OR EXISTS (
    SELECT 1 FROM instagram_scheduled_posts p WHERE p.account_id = instagram_scheduled_post_media.account_id
      AND p.id = instagram_scheduled_post_media.post_id AND p.status IN ('draft','scheduled','preparing'))));
CREATE POLICY worker_write ON instagram_scheduled_post_media FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON instagram_scheduled_post_media TO bodhinox_app;
GRANT INSERT (id, account_id, uploaded_by, media_kind, object_key, content_type, byte_size, width, height, duration_ms)
  ON instagram_scheduled_post_media TO bodhinox_app;
GRANT UPDATE (post_id, position, alt_text) ON instagram_scheduled_post_media TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON instagram_scheduled_post_media TO bodhinox_worker;

-- No double post and no old content, for every role (see the header).
CREATE FUNCTION instagram_scheduled_posts_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE
  content_changed boolean := NEW.kind IS DISTINCT FROM OLD.kind OR NEW.caption IS DISTINCT FROM OLD.caption
    OR NEW.share_to_feed IS DISTINCT FROM OLD.share_to_feed OR NEW.instagram_account_id IS DISTINCT FROM OLD.instagram_account_id;
BEGIN
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'draft' AND NEW.status IN ('scheduled','cancelled'))
    OR (OLD.status = 'scheduled' AND NEW.status IN ('draft','preparing','failed','needs_look','cancelled'))
    OR (OLD.status = 'preparing' AND NEW.status IN ('draft','scheduled','publishing','failed','needs_look','cancelled'))
    OR (OLD.status = 'publishing' AND NEW.status IN ('published','failed','needs_look'))
    OR (OLD.status = 'needs_look' AND NEW.status IN ('published','scheduled','failed','cancelled'))) THEN
    RAISE EXCEPTION 'instagram_post_status_transition' USING ERRCODE = 'check_violation';
  END IF;
  -- Each publish has its own number, and with it its own send key; nothing else changes the number.
  IF NEW.publish_attempt <> OLD.publish_attempt + (NEW.status = 'publishing' AND OLD.status <> 'publishing')::int THEN
    RAISE EXCEPTION 'instagram_post_attempt' USING ERRCODE = 'check_violation';
  END IF;
  IF content_changed AND OLD.status NOT IN ('draft','scheduled','preparing') THEN
    RAISE EXCEPTION 'instagram_post_fixed' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at AND OLD.status NOT IN ('draft','scheduled','preparing')
     AND NOT (OLD.status = 'needs_look' AND NEW.status = 'scheduled') THEN
    RAISE EXCEPTION 'instagram_post_fixed' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.version < OLD.version OR NEW.version = OLD.version AND (content_changed OR NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at) THEN
    RAISE EXCEPTION 'instagram_post_version' USING ERRCODE = 'check_violation';
  END IF;
  -- Meta's container holds the content it was made from, and a used one cannot publish again.
  IF NEW.version > OLD.version OR (OLD.status = 'needs_look' AND NEW.status = 'scheduled') THEN
    NEW.container_id := NULL;
    NEW.container_created_at := NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION instagram_scheduled_posts_guard() FROM PUBLIC;
CREATE TRIGGER instagram_scheduled_posts_guard BEFORE UPDATE ON instagram_scheduled_posts
  FOR EACH ROW EXECUTE FUNCTION instagram_scheduled_posts_guard();

-- The file of a row never changes; a carousel item's container goes with a change of its text or post.
CREATE FUNCTION instagram_scheduled_post_media_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.object_key <> OLD.object_key OR NEW.content_type <> OLD.content_type OR NEW.byte_size <> OLD.byte_size THEN
    RAISE EXCEPTION 'instagram_post_media_fixed' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.alt_text IS DISTINCT FROM OLD.alt_text OR NEW.post_id IS DISTINCT FROM OLD.post_id THEN
    NEW.container_id := NULL;
    NEW.container_created_at := NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION instagram_scheduled_post_media_guard() FROM PUBLIC;
CREATE TRIGGER instagram_scheduled_post_media_guard BEFORE UPDATE ON instagram_scheduled_post_media
  FOR EACH ROW EXECUTE FUNCTION instagram_scheduled_post_media_guard();

-- FORCE RLS applies to the definer too (same pattern as messenger_resolve_owner).
DO $$ BEGIN
  EXECUTE format('CREATE POLICY instagram_posts_due_owner ON instagram_scheduled_posts FOR SELECT TO %I USING (true)', current_user);
END $$;

-- The workspaces with a post to prepare (from 15 minutes before its time), to follow or to publish. Ids only.
CREATE FUNCTION crm_due_instagram_post_accounts()
RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT DISTINCT p.account_id FROM instagram_scheduled_posts p
  WHERE p.status IN ('scheduled','preparing','publishing') AND p.scheduled_at <= now() + interval '15 minutes'
  ORDER BY p.account_id
  LIMIT 5000
$$;
REVOKE ALL ON FUNCTION crm_due_instagram_post_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_due_instagram_post_accounts() TO bodhinox_worker;

COMMIT;
