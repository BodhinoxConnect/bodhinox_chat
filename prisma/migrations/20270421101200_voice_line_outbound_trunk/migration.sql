-- ca3-c: the trunk a line calls out through; null: this line cannot call out. Written by the worker only. The app role cannot read it, as
-- sip_trunk_id: its rights on voice_lines are given column by column. Also the key from a request to its line.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421101200_voice_line_outbound_trunk.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE voice_lines
  ADD COLUMN sip_outbound_trunk_id text,
  ADD CONSTRAINT voice_lines_sip_outbound_trunk_id_check CHECK (sip_outbound_trunk_id ~ '^[A-Za-z0-9_-]{1,128}$') NOT VALID; -- validated in 20270421101500
ALTER TABLE voice_call_requests ADD CONSTRAINT voice_call_requests_line_fkey FOREIGN KEY (account_id, line_id)
  REFERENCES voice_lines(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270421101500
COMMIT;
