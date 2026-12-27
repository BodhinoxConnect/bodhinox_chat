-- ca3-c: validates the keys and the check added NOT VALID in 20270421101100 to 20270421101300. Row writes go on meanwhile.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421101500_voice_call_requests_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE voice_lines VALIDATE CONSTRAINT voice_lines_sip_outbound_trunk_id_check;
ALTER TABLE voice_call_requests VALIDATE CONSTRAINT voice_call_requests_contact_fkey;
ALTER TABLE voice_call_requests VALIDATE CONSTRAINT voice_call_requests_line_fkey;
ALTER TABLE voice_call_requests VALIDATE CONSTRAINT voice_call_requests_call_fkey;
COMMIT;
