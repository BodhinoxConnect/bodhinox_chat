-- ca3-b: the monthly price of a number, taken from the prepaid calling balance: ledger kind 'rent', once per line and first day of the paid
-- month. line_id has no key: a deleted line must not change money. A rent entry takes free money only, never what open holds keep for
-- running calls, and no month that overlaps one already paid for the line; the balance check of ca3-a still refuses
-- anything below zero. The worker adds it, and still no credit, refund or correction.
-- The replaced checks are supersets, validated in 20270421100400.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421100200_voice_wallet_rent.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- AFTER INSERT, so ON CONFLICT DO NOTHING runs it for no dropped row, and after voice_wallet_ledger_apply (triggers run by name): the wallet's
-- row is locked and the balance is the new one, and a hold or another rent is only made under that lock. The caller's own rights: a worker
-- sees its workspace. A paid month ends on the same day of the next one, or on its last day: 31 January, 28 February and 31 March follow
-- each other without overlap, in whatever order they are added.
CREATE FUNCTION voice_rent_entry_check() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM voice_lines l WHERE l.account_id = NEW.account_id AND l.id = NEW.line_id AND l.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'voice_rent_line' USING ERRCODE = '23503';
  END IF;
  IF EXISTS (SELECT 1 FROM voice_wallet_ledger l WHERE l.account_id = NEW.account_id AND l.kind = 'rent' AND l.line_id = NEW.line_id AND l.seq <> NEW.seq
      AND l.period_start < NEW.period_start + interval '1 month' AND NEW.period_start < l.period_start + interval '1 month') THEN
    RAISE EXCEPTION 'voice_rent_overlap' USING ERRCODE = '23514';
  END IF;
  IF (SELECT w.balance_paise FROM voice_wallets w WHERE w.account_id = NEW.account_id)
     < (SELECT COALESCE(sum(h.amount_paise), 0) FROM voice_wallet_holds h WHERE h.account_id = NEW.account_id AND h.state = 'open') THEN
    RAISE EXCEPTION 'voice_rent_not_free' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION voice_rent_entry_check() FROM PUBLIC;

ALTER TABLE voice_wallet_ledger DROP CONSTRAINT voice_wallet_ledger_kind_check; -- additive-exception: replaced below by a superset
ALTER TABLE voice_wallet_ledger DROP CONSTRAINT voice_wallet_ledger_key_check; -- additive-exception: replaced below by a superset
ALTER TABLE voice_wallet_ledger
  ADD COLUMN line_id uuid,
  ADD COLUMN period_start date,
  ADD CONSTRAINT voice_wallet_ledger_kind_check CHECK (kind IN ('topup', 'call', 'credit', 'refund', 'correction', 'rent')) NOT VALID,
  ADD CONSTRAINT voice_wallet_ledger_rent_check CHECK (CASE WHEN kind = 'rent' THEN line_id IS NOT NULL AND period_start IS NOT NULL
    ELSE line_id IS NULL AND period_start IS NULL END) NOT VALID,
  ADD CONSTRAINT voice_wallet_ledger_key_check CHECK (CASE kind WHEN 'topup' THEN entry_key = 'topup:' || topup_id::text
    WHEN 'call' THEN entry_key = 'call:' || call_id::text
    WHEN 'rent' THEN entry_key = 'rent:' || line_id::text || ':' || to_char(period_start::timestamp, 'YYYY-MM-DD')
    ELSE entry_key ~ '^staff:[0-9a-f-]{36}$' END) NOT VALID;
CREATE INDEX voice_wallet_ledger_rent_idx ON voice_wallet_ledger (account_id, line_id, period_start) WHERE kind = 'rent'; -- additive-exception: no rent row exists yet, and the table is altered here anyway
CREATE POLICY worker_rent ON voice_wallet_ledger FOR INSERT TO bodhinox_worker -- additive-exception: brief lock on a table that is altered here anyway
  WITH CHECK (account_id = app_account_id() AND kind = 'rent');
GRANT INSERT (line_id, period_start) ON voice_wallet_ledger TO bodhinox_worker;
CREATE TRIGGER voice_wallet_ledger_rent AFTER INSERT ON voice_wallet_ledger -- additive-exception: brief lock on a table that is altered here anyway
  FOR EACH ROW WHEN (NEW.kind = 'rent') EXECUTE FUNCTION voice_rent_entry_check();
COMMIT;
