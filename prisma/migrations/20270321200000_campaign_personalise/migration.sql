-- v3.1-a: safer personalised campaigns (lib/broadcasts/personalise-flag, lib/broadcasts/person-media).
--   missing_value_mode  what happens to a person whose value is missing and has no fallback text: 'skip' or 'send_empty';
--                       NULL = sent with the value left empty, as every campaign before this
--   person_media_kind   each person gets their own picture or file (broadcast_recipients.header_media_url) of this kind;
--                       NULL = one header for everyone
-- Both checks are NOT VALID here (no table scan under this lock) and validated in 20270321200100. Written only while
-- CAMPAIGN_FALLBACK_VALUES_ENABLED / CAMPAIGN_MEDIA_PER_PERSON_ENABLED are on. Nullable, no default: metadata only. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts
  ADD COLUMN missing_value_mode text,
  ADD COLUMN person_media_kind text,
  ADD CONSTRAINT broadcasts_missing_value_mode_check CHECK (missing_value_mode IS NULL OR missing_value_mode IN ('skip', 'send_empty')) NOT VALID,
  ADD CONSTRAINT broadcasts_person_media_kind_check CHECK (person_media_kind IS NULL OR person_media_kind IN ('image', 'video', 'document')) NOT VALID;

COMMIT;
