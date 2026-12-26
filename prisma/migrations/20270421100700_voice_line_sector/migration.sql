-- ca3-d1: when the workspace answered, with its request for a number, that it is not in a regulated financial sector. Written with the
-- request and never after; null: not answered, as for every request from before.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421100700_voice_line_sector.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE voice_line_requests ADD COLUMN not_regulated_at timestamptz;
GRANT INSERT (not_regulated_at) ON voice_line_requests TO bodhinox_app;
COMMIT;
