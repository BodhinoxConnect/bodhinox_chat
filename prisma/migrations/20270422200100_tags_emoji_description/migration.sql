-- A07 (150): an emoji and a description on a tag, both empty until an admin sets them (behind CONTACT_TOOLS_ENABLED). Additive: two empty
-- columns on one small table; the checks read it once under a short lock. The table's row policies already cover them: every member of the
-- workspace reads, admins write. The browser writes them only through /api/tags (src/lib/contacts/tag-manage.ts).
-- Rollback: unset the switch; the columns can stay. If this fails (lock timeout), nothing is applied:
-- prisma migrate resolve --rolled-back 20270422200100_tags_emoji_description, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE tags
  ADD COLUMN emoji text CHECK (char_length(emoji) BETWEEN 1 AND 16),
  ADD COLUMN description text CHECK (char_length(description) BETWEEN 1 AND 200);

COMMIT;
