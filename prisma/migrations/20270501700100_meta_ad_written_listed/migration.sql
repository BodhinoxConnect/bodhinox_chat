-- Backlog 61: with 200 written ads kept, a further request still gets a row, so the same request sent twice is not charged twice.
-- listed = false: not among the kept ads; the code removes it a day later. A default that is a constant: no table rewrite.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270501700100_meta_ad_written_listed.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE meta_ad_written ADD COLUMN listed boolean NOT NULL DEFAULT true;
COMMIT;
