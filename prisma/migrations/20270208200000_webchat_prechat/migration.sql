-- v1.2-w5 website chat, visitor details: the phone number a visitor typed in the pre-chat form
-- (digits only, never verified). It is kept on the visit so staff can see it and, when it belongs to
-- another contact, link the two by hand. Additive and nullable, no backfill; inert while
-- WEBCHAT_ENABLED is off. No grant or policy change: web_chat_sessions already has RLS enabled and
-- forced, is written by the worker role only and is read by the app role.
SET LOCAL lock_timeout = '5s';

ALTER TABLE web_chat_sessions ADD COLUMN typed_phone text;

-- NOT VALID here; the next migration validates it.
ALTER TABLE web_chat_sessions ADD CONSTRAINT web_chat_sessions_typed_phone_check
  CHECK (typed_phone IS NULL OR typed_phone ~ '^[1-9][0-9]{7,14}$') NOT VALID;
