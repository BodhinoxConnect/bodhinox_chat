SET LOCAL lock_timeout = '5s';

-- Workspace link names: https://<APP_URL>/w/<slug> leads to sign-in and then into that workspace.
-- A convenience entry, never an access control (access stays membership + a live session).
--
-- accounts.slug stays NULLABLE so the previous release, which inserts accounts without it, keeps
-- working after this migration; this release sets it on every new workspace. Stored lowercase and
-- unique case-insensitively. The format check mirrors src/lib/account/slug.ts (reserved words are
-- refused by the app; the backfill below avoids them too).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20261208000000_account_slugs.

ALTER TABLE accounts ADD COLUMN slug text;

-- accounts holds one row per workspace (small); building the index takes moments under the 5 s lock wait.
CREATE UNIQUE INDEX accounts_slug_lower_key ON accounts (lower(slug)); -- additive-exception: small table, unique index must exist with the backfill in one step

-- Backfill: slugify the name (lowercase ASCII letters and digits, other runs -> '-', trimmed, at most
-- 32), 'workspace' when that is shorter than 3 or reserved, and '-2', '-3', ... on a collision, in
-- created_at order so the oldest workspace keeps the plain name.
DO $$
DECLARE
  account record;
  base text;
  candidate text;
  n int;
  reserved text[] := ARRAY['login','signup','logout','api','admin','platform','settings','app','www','w','s','r','book',
    'shop','join','auth','help','privacy','terms','contact','pricing','dashboard','inbox','support','billing','status',
    'meta','facebook','whatsapp','instagram','bodhinox'];
BEGIN
  FOR account IN SELECT id, name FROM accounts WHERE slug IS NULL ORDER BY created_at, id LOOP
    base := btrim(left(btrim(regexp_replace(lower(account.name), '[^a-z0-9]+', '-', 'g'), '-'), 32), '-');
    IF length(base) < 3 OR base = ANY(reserved) OR base LIKE 'whatsapp%' OR base LIKE 'meta-%' OR base LIKE 'facebook%' THEN
      base := 'workspace';
    END IF;
    candidate := base;
    n := 1;
    WHILE EXISTS (SELECT 1 FROM accounts WHERE lower(slug) = candidate) LOOP
      n := n + 1;
      candidate := rtrim(left(base, 32 - length('-' || n)), '-') || '-' || n;
    END LOOP;
    UPDATE accounts SET slug = candidate WHERE id = account.id;
  END LOOP;
END $$;

ALTER TABLE accounts ADD CONSTRAINT accounts_slug_format CHECK (
  slug IS NULL OR (length(slug) BETWEEN 3 AND 32 AND slug ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])$' AND position('--' in slug) = 0 AND slug = lower(slug))
) NOT VALID;
ALTER TABLE accounts VALIDATE CONSTRAINT accounts_slug_format;
