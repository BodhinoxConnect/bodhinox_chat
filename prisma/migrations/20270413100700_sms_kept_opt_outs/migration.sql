-- v2.3-b: a person's "stop promotional SMS" outlives the contact. Without this, deleting a contact and importing or creating it again lost the
-- stop, also within the 90 days in which nobody may opt the person in again.
--
-- sms_kept_opt_outs  one row per workspace and number: the time of the opt-out and a one-way code of the number, SHA-256 over the workspace id
--                    and phone_normalized. Never the number, a name or an id of the contact. The code is no secret: whoever has this table can try
--                    out all Indian mobile numbers, so it is personal data, not anonymous. The database writes the row and has no server
--                    key (ENCRYPTION_KEY is only in the web and worker processes), so it cannot be a keyed code.
--                    Kept after a deletion and an erasure, until an allowed new opt-in or the end of the workspace.
-- The three functions are run by the triggers on contacts that 20270413100800 adds, as the owner: no role gets any right on the table.
-- New, empty table. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413100700_sms_kept_opt_outs.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE sms_kept_opt_outs (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  number_code bytea NOT NULL CHECK (octet_length(number_code) = 32),
  opted_out_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, number_code)
);
ALTER TABLE sms_kept_opt_outs ENABLE ROW LEVEL SECURITY;
ALTER TABLE sms_kept_opt_outs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON sms_kept_opt_outs FROM PUBLIC;
-- FORCE RLS applies to the owner too; the functions below run as the owner.
CREATE POLICY sms_kept_opt_outs_migration_owner ON sms_kept_opt_outs FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);

-- The digits as contacts.phone_normalized has them; that column is not filled yet in a BEFORE trigger. An Indian mobile number gets one code in
-- every notation (9712345678, 09712345678, +91 97123 45678, 0091..., 091...): a code is one-way, so it cannot be made again for a better notation later.
-- A number with a plus sign has its country code, so ten digits of another country (+65 8123 4567) stay their own number. Without the plus sign
-- they cannot be told from an Indian number and get its code: that can only hold back an SMS, never send one.
CREATE FUNCTION sms_number_code(p_account uuid, p_phone text) RETURNS bytea
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT sha256(convert_to(p_account::text || ':' || ltrim(regexp_replace(
    CASE WHEN p_phone ~ '^\s*\+' THEN '+' ELSE '' END || regexp_replace(p_phone, '\D', '', 'g'),
    '^(?:\+?0{0,2}910?|0?)([6-9]\d{9})$', '91\1'), '+'), 'UTF8'))
$$;
REVOKE ALL ON FUNCTION sms_number_code(uuid, text) FROM PUBLIC;

-- An opted-out contact is deleted, or gets another number.
CREATE FUNCTION keep_sms_opt_out() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- From accounts: when the whole workspace is being deleted there is no row to keep it for.
  INSERT INTO sms_kept_opt_outs (account_id, number_code, opted_out_at)
    SELECT a.id, sms_number_code(a.id, OLD.phone), OLD.sms_opted_out_at FROM accounts a WHERE a.id = OLD.account_id
  ON CONFLICT (account_id, number_code) DO UPDATE SET opted_out_at = GREATEST(sms_kept_opt_outs.opted_out_at, EXCLUDED.opted_out_at);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION keep_sms_opt_out() FROM PUBLIC;

-- A contact is created with a number, or gets one: with the stop that was kept for it.
CREATE FUNCTION restore_sms_opt_out() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  NEW.sms_opted_out_at := GREATEST(NEW.sms_opted_out_at, (SELECT k.opted_out_at FROM sms_kept_opt_outs k
    WHERE k.account_id = NEW.account_id AND k.number_code = sms_number_code(NEW.account_id, NEW.phone)));
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION restore_sms_opt_out() FROM PUBLIC;

-- The opt-out of a contact was cleared, which only an allowed new opt-in does (src/lib/sms/consent.ts).
CREATE FUNCTION forget_sms_opt_out() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  DELETE FROM sms_kept_opt_outs WHERE account_id = NEW.account_id AND number_code = sms_number_code(NEW.account_id, NEW.phone);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION forget_sms_opt_out() FROM PUBLIC;

COMMIT;
