// ca3-a: the prepaid calling balance on a real PostgreSQL (prisma/migrations/20270420100000_voice_wallet and the functions after it):
// money moves only through the ledger, never below zero and never twice; who may write what; workspace isolation; the staff function;
// the charging rule and the usage report; and a purge that takes everything with it. The price of 600 paise is invented.
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const connectionString = process.env.TEST_DATABASE_URL;
const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const STAFF = `wallet-${randomUUID().slice(0, 8)}@example.invalid`, REASON = 'Written by a database test';
const PRICE = 600;
type Role = 'app' | 'worker' | 'platform';
type Member = 'owner' | 'admin' | 'agent' | 'viewer';
type Row = Record<string, unknown>;

let pool: pg.Pool;
const all = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as Row[];
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];

/** Runs as a constrained role inside one workspace, as withTenant does; row security applies. Commits unless it throws. */
async function as<T>(role: Role, account: string, work: (db: pg.PoolClient) => Promise<T>, member: Member = 'owner'): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(`SET LOCAL ROLE bodhinox_${role}`);
    await db.query("SELECT set_config('app.account_id',$1,true), set_config('app.user_id',$2,true), set_config('app.account_role',$3,true)",
      [role === 'platform' ? '' : account, account === A ? ownerA : ownerB, member]);
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}
const run = (role: Role, account: string, sql: string, params: unknown[] = [], member: Member = 'owner') =>
  as(role, account, (db) => db.query(sql, params), member);
/** The PostgreSQL error code, or the number of rows the statement touched. */
const outcome = (promise: Promise<pg.QueryResult>) => promise.then((r) => r.rowCount, (error: { code?: string }) => error.code ?? String(error));
/** The fixed code a platform function refuses with. */
const refusal = (promise: Promise<unknown>) => promise.then(() => 'accepted', (error: Error) => error.message);
const DENIED = '42501', FK = '23503', UNIQUE = '23505', CHECK = '23514';

const balance = async (account: string) => Number((await one('SELECT balance_paise FROM voice_wallets WHERE account_id=$1', [account]))?.balance_paise ?? 0);
const entries = async (account: string) => Number((await one('SELECT count(*) AS n FROM voice_wallet_ledger WHERE account_id=$1', [account])).n);
const ledgerSum = async (account: string) => Number((await one('SELECT COALESCE(sum(amount_paise),0) AS n FROM voice_wallet_ledger WHERE account_id=$1', [account])).n);
/** Staff add or take money: the only way to give a balance without a payment. */
const staff = async (account: string, kind: string, paise: number, over: { topup?: string; request?: string; reason?: string; fromCredit?: boolean } = {}) =>
  (await run('platform', account, 'SELECT crm_platform_voice_wallet_entry($1,$2,$3,$4,$5,$6,$7,$8) AS r',
    [account, kind, paise, over.topup ?? null, over.request ?? randomUUID(), STAFF, over.reason ?? REASON, over.fromCredit ?? false])).rows[0].r as
    { changed: boolean; seq: number; kind: string; amount_paise: number; balance_paise: number; held_paise: number; left_paise: number | null };
/** Brings the free balance to exactly this much. */
async function setFree(account: string, paise: number) {
  const now = (await staff(account, 'credit', 1)), extra = now.balance_paise - now.held_paise - paise;
  if (extra) await staff(account, extra > 0 ? 'correction' : 'credit', Math.abs(extra));
}
const CALL_ENTRY = "INSERT INTO voice_wallet_ledger(kind,amount_paise,entry_key,call_id,seconds,paise_per_minute) VALUES('call',$2,'call:' || $1::text,$1::uuid,60,600)";
const HOLD = 'INSERT INTO voice_wallet_holds(call_id,amount_paise,paise_per_minute,max_seconds) VALUES($1,$2,600,300)';
async function topup(account: string, credit: number, status = 'paid') {
  const id = randomUUID(), code = randomBytes(7).toString('hex');
  await run('worker', account, `INSERT INTO voice_topups(id,credit_paise,charge_paise,status,provider_order_id,provider_payment_id,paid_at)
    VALUES($1,$2,$2,$3,$4,$5,now())`, [id, credit, status, `order_${code}`, `pay_${code}`]);
  return { id, order: `order_${code}` };
}
const creditTopup = (account: string, id: string, paise: number) =>
  run('worker', account, "INSERT INTO voice_wallet_ledger(kind,amount_paise,entry_key,topup_id) VALUES('topup',$2,'topup:' || $1::text,$1::uuid) ON CONFLICT DO NOTHING", [id, paise]);

describe.skipIf(!connectionString)('Calling balance on PostgreSQL (ca3-a)', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString, max: 6 });
    if (!/test/i.test((await one('SELECT current_database() AS name')).name as string)) throw new Error('Requires an isolated test database');
    await all("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Wallet test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, ownerB]]);
    await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Wallet A',$2),($3,'Wallet B',$4)", [A, ownerA, B, ownerB]);
    await all("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, ownerA, B, ownerB]);
    for (const account of [A, B]) await run('worker', account, 'INSERT INTO voice_wallets(account_id) VALUES($1)', [account]);
  });
  afterAll(async () => {
    try {
      await all('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await all('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]);
      await all('DELETE FROM voice_rate_cards WHERE created_by_email=$1', [STAFF]);
    } finally {
      await pool?.end();
    }
  });

  describe('the balance', () => {
    it('ON CONFLICT DO NOTHING does not move it: the same top-up or call again changes nothing', async () => {
      await setFree(A, 0);
      const paid = await topup(A, 5000), call = randomUUID();
      expect(await outcome(creditTopup(A, paid.id, 5000))).toBe(1);
      expect(await balance(A)).toBe(5000);
      expect(await outcome(creditTopup(A, paid.id, 5000))).toBe(0);
      expect(await balance(A)).toBe(5000);
      expect(await outcome(run('worker', A, CALL_ENTRY, [call, -PRICE]))).toBe(1);
      expect(await outcome(run('worker', A, `${CALL_ENTRY} ON CONFLICT DO NOTHING`, [call, -PRICE]))).toBe(0);
      expect(await outcome(run('worker', A, CALL_ENTRY, [call, -PRICE]))).toBe(UNIQUE);
      expect(await balance(A)).toBe(5000 - PRICE);
      expect(await ledgerSum(A)).toBe(5000 - PRICE);
    });

    it('is never negative: the database refuses a direct entry that is too large, and keeps no row of it', async () => {
      await setFree(A, 500);
      const rows = await entries(A);
      expect(await outcome(run('worker', A, CALL_ENTRY, [randomUUID(), -501]))).toBe(CHECK);
      expect(await outcome(pool.query(`${CALL_ENTRY.replace('(kind,', '(account_id,kind,').replace("VALUES('call'", `VALUES('${A}','call'`)}`, [randomUUID(), -501]))).toBe(CHECK);
      expect([await balance(A), await entries(A)]).toEqual([500, rows]);
      expect(await outcome(run('worker', A, CALL_ENTRY, [randomUUID(), -500]))).toBe(1);
      expect(await balance(A)).toBe(0);
    });

    it('two transactions at once cannot spend the same money', async () => {
      await setFree(A, PRICE);
      let both!: () => void;
      const ready = new Promise<void>((resolve) => { both = resolve; });
      let waiting = 0;
      const spend = () => outcome(as('worker', A, async (db) => {
        await db.query('SELECT 1 FROM voice_wallet_ledger LIMIT 1');
        if (++waiting === 2) both();
        await ready;
        return db.query(CALL_ENTRY, [randomUUID(), -PRICE]);
      }));
      expect((await Promise.all([spend(), spend()])).map(String).sort()).toEqual(['1', CHECK]);
      expect(await balance(A)).toBe(0);
      expect(await ledgerSum(A)).toBe(0);
    });

    it('nobody writes it directly, not even the table owner, and no entry is made without a wallet', async () => {
      await setFree(A, 500);
      const set = 'UPDATE voice_wallets SET balance_paise=1000000 WHERE account_id=$1';
      expect(await outcome(run('app', A, set, [A]))).toBe(DENIED);
      expect(await outcome(run('worker', A, set, [A]))).toBe(DENIED);
      expect(await outcome(pool.query(set, [A]))).toBe(DENIED);
      const account = randomUUID();
      await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Wallet C',$2)", [account, ownerA]);
      try {
        const withMoney = 'INSERT INTO voice_wallets(account_id,balance_paise) VALUES($1,1000000)';
        expect(await outcome(run('app', account, withMoney, [account]))).toBe(DENIED);
        expect(await outcome(run('worker', account, withMoney, [account]))).toBe(DENIED);
        expect(await outcome(pool.query(withMoney, [account]))).toBe(DENIED);
        expect(await outcome(run('worker', account, CALL_ENTRY, [randomUUID(), -PRICE]))).toBe(FK);
        expect(await entries(account)).toBe(0);
      } finally {
        await all('DELETE FROM accounts WHERE id=$1', [account]);
      }
      expect(await balance(A)).toBe(500);
    });
  });

  describe('the ledger', () => {
    it('cannot be changed: UPDATE, DELETE and TRUNCATE fail for the app, the worker and the owner', async () => {
      await staff(A, 'credit', 100);
      const before = await all('SELECT * FROM voice_wallet_ledger WHERE account_id=$1 ORDER BY seq', [A]);
      const params = [A];
      for (const sql of ['UPDATE voice_wallet_ledger SET amount_paise=amount_paise+1 WHERE account_id=$1', 'UPDATE voice_wallet_ledger SET created_at=now() WHERE account_id=$1',
        'DELETE FROM voice_wallet_ledger WHERE account_id=$1']) {
        expect(await outcome(run('app', A, sql, params)), sql).toBe(DENIED);
        expect(await outcome(run('worker', A, sql, params)), sql).toBe(DENIED);
        expect(await outcome(pool.query(sql, params)), sql).toBe(DENIED);
      }
      for (const role of ['app', 'worker'] as const) expect(await outcome(run(role, A, 'TRUNCATE voice_wallet_ledger')), role).toBe(DENIED);
      expect(await outcome(pool.query('TRUNCATE voice_wallet_ledger'))).toBe(DENIED);
      expect(await all('SELECT * FROM voice_wallet_ledger WHERE account_id=$1 ORDER BY seq', [A])).toEqual(before);
    });

    it('the worker adds top-ups and calls only, the app nothing, and neither sets the time or the order of a row', async () => {
      const paid = await topup(A, 1000), rows = await entries(A);
      const insert = 'INSERT INTO voice_wallet_ledger(kind,amount_paise,entry_key,topup_id) VALUES($1,$2,$3,$4)';
      for (const [kind, paise, id] of [['credit', 100, null], ['correction', -1, null], ['refund', -100, paid.id]] as const) {
        expect(await outcome(run('worker', A, insert, [kind, paise, `staff:${randomUUID()}`, id])), kind).toBe(DENIED);
        expect(await outcome(run('app', A, insert, [kind, paise, `staff:${randomUUID()}`, id])), kind).toBe(DENIED);
      }
      expect(await outcome(run('app', A, CALL_ENTRY, [randomUUID(), -1]))).toBe(DENIED);
      const call = randomUUID();
      expect(await outcome(run('worker', A, "INSERT INTO voice_wallet_ledger(kind,amount_paise,entry_key,call_id,seconds,paise_per_minute,created_at) VALUES('call',-1,'call:' || $1::text,$1::uuid,1,600,now())",
        [call]))).toBe(DENIED);
      expect(await outcome(run('worker', A, "INSERT INTO voice_wallet_ledger(seq,kind,amount_paise,entry_key,call_id,seconds,paise_per_minute) OVERRIDING SYSTEM VALUE VALUES(1,'call',-1,'call:' || $1::text,$1::uuid,1,600)",
        [call]))).toBe(DENIED);
      expect(await entries(A)).toBe(rows);
    });

    it('a top-up entry must be exactly what the top-up credits', async () => {
      const paid = await topup(A, 5000), money = await balance(A), rows = await entries(A);
      for (const paise of [1, 4900, 5001, 500_000]) expect(await outcome(creditTopup(A, paid.id, paise)), String(paise)).toBe(CHECK);
      expect([await balance(A), await entries(A)]).toEqual([money, rows]);
      expect(await outcome(creditTopup(A, paid.id, 5000))).toBe(1);
      expect(await balance(A)).toBe(money + 5000);
    });

    it('refuses a wrong sign, a key that names something else, a call without its length and price, and an unknown or foreign top-up', async () => {
      await setFree(A, 5000);
      const paid = await topup(A, 1000), foreign = await topup(B, 1000), id = randomUUID();
      const add = (over: Row) => {
        const row: Row = { kind: 'call', amount_paise: -10, entry_key: `call:${id}`, call_id: id, seconds: 1, paise_per_minute: PRICE, ...over };
        const columns = Object.keys(row);
        return outcome(run('worker', A, `INSERT INTO voice_wallet_ledger(${columns.join(',')}) VALUES(${columns.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row)));
      };
      const bare = { call_id: null, seconds: null, paise_per_minute: null };
      for (const over of [{ amount_paise: 10 }, { amount_paise: 0 }, { entry_key: `call:${randomUUID()}` }, { entry_key: `topup:${id}` }, { call_id: null }, { seconds: null }, { seconds: 0 },
        { paise_per_minute: null }, { topup_id: paid.id }, { ...bare, kind: 'topup', amount_paise: -10, entry_key: `topup:${paid.id}`, topup_id: paid.id },
        { ...bare, kind: 'topup', amount_paise: 10, entry_key: `topup:${id}`, topup_id: null }, { ...bare, kind: 'topup', amount_paise: 10, entry_key: 'topup:other', topup_id: paid.id }])
        expect(await add(over), JSON.stringify(over)).toBe(CHECK);
      for (const other of [randomUUID(), foreign.id])
        expect(await add({ ...bare, kind: 'topup', amount_paise: 10, entry_key: `topup:${other}`, topup_id: other })).toBe(FK);
      expect(await balance(A)).toBe(5000);
      expect(await add({})).toBe(1);
      expect(await balance(A)).toBe(4990);
    });
  });

  describe('workspace isolation and roles', () => {
    const TABLES = ['voice_wallets', 'voice_wallet_ledger', 'voice_wallet_holds', 'voice_topups'];

    it('another workspace reads, changes, deletes and plants nothing, as app or worker', async () => {
      await staff(A, 'credit', 100);
      await topup(A, 1000);
      const held = randomUUID();
      await run('worker', A, HOLD, [held, 10]);
      for (const table of TABLES) {
        const rows = await all(`SELECT * FROM ${table} WHERE account_id=$1`, [A]);
        expect(rows.length, table).toBeGreaterThan(0);
        for (const role of ['app', 'worker'] as const) {
          expect((await run(role, A, `SELECT * FROM ${table}`)).rows.length, `${table} ${role} own`).toBe(rows.length);
          expect((await run(role, B, `SELECT * FROM ${table} WHERE account_id=$1`, [A])).rows, `${table} ${role}`).toEqual([]);
          const column = { voice_wallets: 'updated_at=now()', voice_wallet_holds: "state='released'", voice_topups: "status='failed'", voice_wallet_ledger: 'seconds=1' }[table];
          expect([0, DENIED], `${table} ${role}`).toContain(await outcome(run(role, B, `UPDATE ${table} SET ${column} WHERE account_id=$1`, [A])));
          expect(await outcome(run(role, B, `DELETE FROM ${table} WHERE account_id=$1`, [A])), `${table} ${role}`).toBe(DENIED);
        }
        expect(await all(`SELECT * FROM ${table} WHERE account_id=$1`, [A])).toEqual(rows);
      }
      const call = randomUUID();
      expect(await outcome(run('worker', B, 'INSERT INTO voice_wallet_holds(account_id,call_id,amount_paise,paise_per_minute,max_seconds) VALUES($1,$2,1,1,1)', [A, call]))).toBe(DENIED);
      expect(await outcome(run('worker', B, 'INSERT INTO voice_topups(account_id,credit_paise,charge_paise) VALUES($1,100,100)', [A]))).toBe(DENIED);
      expect(await outcome(run('worker', B, "INSERT INTO voice_wallet_ledger(account_id,kind,amount_paise,entry_key,call_id,seconds,paise_per_minute) VALUES($1,'call',-1,'call:' || $2::text,$2::uuid,1,1)",
        [A, call]))).toBe(DENIED);
      await run('worker', A, "UPDATE voice_wallet_holds SET state='released', settled_at=now() WHERE call_id=$1", [held]);
    });

    it('agents and viewers see no money; an admin sets the two limits and nothing else', async () => {
      for (const member of ['agent', 'viewer'] as const) {
        for (const table of TABLES) expect((await run('app', A, `SELECT * FROM ${table}`, [], member)).rows, `${table} ${member}`).toEqual([]);
        expect(await outcome(run('app', A, 'UPDATE voice_wallets SET daily_cap_paise=100', [], member))).toBe(0);
      }
      const caps = `INSERT INTO voice_wallets(account_id,daily_cap_paise,monthly_cap_paise,updated_by) VALUES($1,$2,$3,$4)
        ON CONFLICT (account_id) DO UPDATE SET daily_cap_paise=EXCLUDED.daily_cap_paise, monthly_cap_paise=EXCLUDED.monthly_cap_paise, updated_by=EXCLUDED.updated_by`;
      expect(await outcome(run('app', A, caps, [A, 50000, null, ownerA], 'agent'))).toBe(DENIED);
      const money = await balance(A);
      expect(await outcome(run('app', A, caps, [A, 50000, 900000, ownerA], 'admin'))).toBe(1);
      expect(await one('SELECT daily_cap_paise::int AS d, monthly_cap_paise::int AS m, updated_by FROM voice_wallets WHERE account_id=$1', [A])).toEqual({ d: 50000, m: 900000, updated_by: ownerA });
      expect(await outcome(run('app', A, caps, [A, 0, null, ownerA], 'admin'))).toBe(CHECK);
      expect(await outcome(run('app', A, caps, [A, null, null, ownerA], 'admin'))).toBe(1);
      expect(await balance(A)).toBe(money);
      // The worker may lock the wallet, and may not touch the limits.
      expect(await outcome(run('worker', A, 'SELECT 1 FROM voice_wallets FOR UPDATE'))).toBe(1);
      expect(await outcome(run('worker', A, 'UPDATE voice_wallets SET daily_cap_paise=1'))).toBe(DENIED);
      for (const sql of ['INSERT INTO voice_topups(credit_paise,charge_paise) VALUES(100,100)', "UPDATE voice_topups SET status='paid'", "UPDATE voice_wallet_holds SET state='released'"])
        expect(await outcome(run('app', A, sql)), sql).toBe(DENIED);
    });
  });

  describe('holds and top-ups', () => {
    it('one hold per call; it only shrinks while open, is charged at most what it holds, and never changes once closed', async () => {
      const call = randomUUID(), change = (set: string) => outcome(run('worker', A, `UPDATE voice_wallet_holds SET ${set} WHERE call_id=$1`, [call]));
      expect(await outcome(run('worker', A, HOLD, [call, 3000]))).toBe(1);
      expect(await outcome(run('worker', A, HOLD, [call, 3000]))).toBe(UNIQUE);
      expect(await outcome(run('worker', B, HOLD, [call, 3000]))).toBe(1);
      expect(await change('amount_paise=3001')).toBe(DENIED);
      expect(await change('paise_per_minute=1')).toBe(DENIED);
      expect(await change('amount_paise=1000, seconds=100')).toBe(1);
      expect(await change("state='charged', charged_paise=1001, settled_at=now()")).toBe(CHECK);
      expect(await change("state='charged', settled_at=now()")).toBe(CHECK);
      expect(await change("state='released'")).toBe(CHECK);
      expect((await run('worker', A, 'SELECT account_id FROM crm_accounts_with_open_voice_holds()')).rows.map((r) => r.account_id)).toEqual(expect.arrayContaining([A, B]));
      expect(await change("state='charged', charged_paise=1000, settled_at=now()")).toBe(1);
      for (const set of ["state='open', charged_paise=0, settled_at=NULL", 'charged_paise=1', 'seconds=1']) expect(await change(set), set).toBe(DENIED);
      await run('worker', B, "UPDATE voice_wallet_holds SET state='released', reason='missed', settled_at=now() WHERE state='open'");
      expect((await run('worker', A, 'SELECT account_id FROM crm_accounts_with_open_voice_holds()')).rows.map((r) => r.account_id)).not.toContain(B);
    });

    it('a top-up is in whole rupees, is paid only with a payment, and its order or payment is never used twice; its amounts are fixed', async () => {
      const insert = 'INSERT INTO voice_topups(credit_paise,charge_paise,status,provider_order_id) VALUES($1,$2,$3,$4)';
      for (const args of [[150, 200, 'created', null], [0, 0, 'created', null], [200, 100, 'created', null], [100, 118, 'paid', null], [100, 118, 'created', 'other']])
        expect(await outcome(run('worker', A, insert, args)), JSON.stringify(args)).toBe(CHECK);
      const paid = await topup(A, 100);
      expect(await outcome(run('worker', B, insert, [100, 118, 'created', paid.order]))).toBe(UNIQUE);
      expect(await outcome(run('worker', A, 'UPDATE voice_topups SET credit_paise=100000 WHERE id=$1', [paid.id]))).toBe(DENIED);
      // The one lookup without a workspace.
      const found = (order: string) => run('worker', B, 'SELECT * FROM crm_voice_topup_for_order($1)', [order]).then((r) => r.rows);
      expect(await found(paid.order)).toEqual([{ account_id: A, topup_id: paid.id }]);
      expect(await found('order_unknown')).toEqual([]);
    });

    it('the staff list accepts the new kinds and still refuses unknown ones', async () => {
      const kinds = ['event_error', 'wallet_mismatch', 'wallet_left', 'topup_amount', 'topup_second_payment', 'topup_unknown', 'topup_not_credited', 'topup_refund_unrecorded', 'topup_dispute'];
      const ref = `test:${randomUUID()}`, insert = 'INSERT INTO billing_reconciliation_items(kind,source_ref) VALUES($1,$2)';
      for (const kind of kinds) expect(await outcome(run('worker', A, insert, [kind, ref])), kind).toBe(1);
      expect(await outcome(run('worker', A, insert, ['wallet_other', ref]))).toBe(CHECK);
      await all('DELETE FROM billing_reconciliation_items WHERE source_ref=$1', [ref]);
      expect(await one("SELECT convalidated AS ok FROM pg_constraint WHERE conname='billing_reconciliation_items_kind_check'")).toEqual({ ok: true });
    });
  });

  describe('the staff function', () => {
    it('adds and takes money once per request, with both audit rows; the same request again is harmless, also at the same moment', async () => {
      await setFree(A, 0);
      const audit = () => one("SELECT (SELECT count(*)::int FROM platform_audit_log WHERE target_account_id=$1 AND action LIKE 'voice_wallet.%') AS platform, (SELECT count(*)::int FROM audit_logs WHERE account_id=$1 AND action LIKE 'voice_wallet.%') AS tenant", [A]);
      const before = await audit() as { platform: number; tenant: number }, request = randomUUID();
      const first = await staff(A, 'credit', 5000, { request });
      expect(first).toMatchObject({ changed: true, kind: 'credit', amount_paise: 5000, balance_paise: 5000 });
      expect(await staff(A, 'credit', 5000, { request })).toEqual({ ...first, changed: false });
      const again = randomUUID();
      const both = await Promise.all([staff(A, 'correction', 1000, { request: again }), staff(A, 'correction', 1000, { request: again })]);
      expect(both.map((r) => r.changed).sort()).toEqual([false, true]);
      expect(await balance(A)).toBe(4000);
      expect(await audit()).toEqual({ platform: before.platform + 2, tenant: before.tenant + 2 });
      // A repeat still answers when the money of the first one is spent.
      await setFree(A, 0);
      expect(await staff(A, 'correction', 1000, { request: again })).toMatchObject({ changed: false, balance_paise: 0 });
      expect(await refusal(staff(A, 'credit', 5001, { request }))).toBe('wallet_request_reused');
      expect(await refusal(staff(A, 'correction', 5000, { request }))).toBe('wallet_request_reused');
      expect(await balance(A)).toBe(0);
    });

    it('a refund needs a paid top-up of this workspace and takes at most what is left of it; free credit is never refunded', async () => {
      await setFree(A, 0);
      await staff(A, 'credit', 100_000);
      const paid = await topup(A, 5000), open = await topup(A, 5000, 'created'), foreign = await topup(B, 5000), uncredited = await topup(A, 5000);
      await creditTopup(A, paid.id, 5000);
      await creditTopup(B, foreign.id, 5000);
      expect(await refusal(staff(A, 'refund', 100))).toBe('invalid_wallet_entry');
      expect(await refusal(staff(A, 'refund', 150, { topup: paid.id }))).toBe('invalid_wallet_entry');
      expect(await refusal(staff(A, 'credit', 100, { topup: paid.id }))).toBe('invalid_wallet_entry');
      for (const other of [open.id, foreign.id, randomUUID()]) expect(await refusal(staff(A, 'refund', 100, { topup: other }))).toBe('unknown_topup');
      expect(await refusal(staff(A, 'refund', 100, { topup: uncredited.id }))).toBe('wallet_refund_too_high');
      expect(await refusal(staff(A, 'refund', 5100, { topup: paid.id }))).toBe('wallet_refund_too_high');
      expect(await staff(A, 'refund', 3000, { topup: paid.id })).toMatchObject({ changed: true, amount_paise: -3000 });
      expect(await refusal(staff(A, 'refund', 2100, { topup: paid.id }))).toBe('wallet_refund_too_high');
      const both = await Promise.all([refusal(staff(A, 'refund', 2000, { topup: paid.id })), refusal(staff(A, 'refund', 2000, { topup: paid.id }))]);
      expect(both.sort()).toEqual(['accepted', 'wallet_refund_too_high']);
      expect(await balance(A)).toBe(100_000);
    });

    it('never takes money that an open call holds, also when the call begins at the same moment', async () => {
      await setFree(A, 3000);
      const call = randomUUID();
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => { locked = resolve; });
      const admission = as('worker', A, async (db) => {
        await db.query('SELECT balance_paise FROM voice_wallets FOR UPDATE');
        locked();
        await new Promise((resolve) => setTimeout(resolve, 300));
        await db.query(HOLD, [call, 3000]);
      });
      await holding;
      expect(await refusal(staff(A, 'correction', 1))).toBe('wallet_balance_too_low');
      await admission;
      await run('worker', A, "UPDATE voice_wallet_holds SET state='released', settled_at=now() WHERE call_id=$1", [call]);
      expect(await staff(A, 'correction', 3000)).toMatchObject({ changed: true });
      expect(await refusal(staff(A, 'correction', 1_000_000_000_000))).toBe('wallet_balance_too_low');
    });

    it('a refund and a repeated payment event for the same top-up never wait for each other', async () => {
      await setFree(A, 0);
      const paid = await topup(A, 5000);
      await creditTopup(A, paid.id, 5000);
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => { locked = resolve; });
      const event = as('worker', A, async (db) => {
        await db.query('SELECT status FROM voice_topups WHERE id=$1 FOR UPDATE', [paid.id]);
        locked();
        await new Promise((resolve) => setTimeout(resolve, 300));
        await db.query('SELECT balance_paise FROM voice_wallets FOR UPDATE');
      });
      await holding;
      expect(await refusal(staff(A, 'refund', 5000, { topup: paid.id }))).toBe('accepted');
      await event;
      expect(await balance(A)).toBe(0);
    });

    describe('free credit is never paid back', () => {
      const made: string[] = [];
      const fresh = async () => {
        const id = randomUUID();
        made.push(id);
        await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Wallet refund',$2)", [id, ownerA]);
        await run('worker', id, 'INSERT INTO voice_wallets(account_id) VALUES($1)', [id]);
        return id;
      };
      const pay = async (account: string, paise: number) => { const t = await topup(account, paise); await creditTopup(account, t.id, paise); return t.id; };
      const spend = (account: string, paise: number) => run('worker', account, CALL_ENTRY, [randomUUID(), -paise]);
      const refund = (account: string, id: string, paise: number) => refusal(staff(account, 'refund', paise, { topup: id }));
      /** What the console shows as the limit of each top-up; the refund itself must refuse one rupee more and accept exactly this. */
      const limits = async (account: string) => Object.fromEntries((((await run('platform', account, 'SELECT crm_platform_voice_wallet($1) AS w', [account])).rows[0].w as
        { topups: { id: string; refundable_paise: number }[] }).topups).map((t) => [t.id, t.refundable_paise]));
      afterAll(() => all('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [made]));

      it('not when the paid money is spent and only free credit is left', async () => {
        const account = await fresh(), id = await pay(account, 100_000);
        await spend(account, 100_000);
        await staff(account, 'credit', 100_000);
        expect(await limits(account)).toEqual({ [id]: 0 });
        for (const paise of [100, 100_000]) expect(await refund(account, id, paise)).toBe('wallet_refund_free_credit');
        expect(await balance(account)).toBe(100_000);
      });

      it('but free credit that was used up earlier takes nothing from a later top-up', async () => {
        const account = await fresh();
        await staff(account, 'credit', 100_000);
        await spend(account, 100_000);
        const id = await pay(account, 50_000);
        expect(await limits(account)).toEqual({ [id]: 50_000 });
        expect(await refund(account, id, 50_000)).toBe('accepted');
        expect(await balance(account)).toBe(0);
      });

      it('with credit before and after the top-up: paid money is spent first, and the limit shown is the limit applied', async () => {
        const account = await fresh();
        await staff(account, 'credit', 10_000);
        const id = await pay(account, 50_000);
        await staff(account, 'credit', 20_000);
        await spend(account, 15_050); // 34,950 paid and 30,000 free are left
        expect(await limits(account)).toEqual({ [id]: 34_900 });
        expect(await refund(account, id, 35_000)).toBe('wallet_refund_free_credit');
        const call = randomUUID();
        await run('worker', account, HOLD, [call, 5_000]);
        expect(await limits(account)).toEqual({ [id]: 29_900 });
        expect(await refund(account, id, 30_000)).toBe('wallet_refund_free_credit');
        expect(await refund(account, id, 29_900)).toBe('accepted');
        expect(await limits(account)).toEqual({ [id]: 0 });
        await run('worker', account, "UPDATE voice_wallet_holds SET state='released', settled_at=now() WHERE call_id=$1", [call]);
        // Spent into the free credit, and then paid again: only as much as the new money can go back.
        await spend(account, 15_050);
        const second = await pay(account, 20_000);
        expect(await limits(account)).toEqual({ [id]: 20_000, [second]: 20_000 });
      });

      it('free credit given by mistake can be taken back as such, and the paid money can still be refunded', async () => {
        const account = await fresh(), id = await pay(account, 100_000);
        await staff(account, 'credit', 100_000);
        const request = randomUUID();
        expect(await staff(account, 'correction', 100_000, { fromCredit: true, request })).toMatchObject({ changed: true, balance_paise: 100_000, left_paise: null });
        expect(await limits(account)).toEqual({ [id]: 100_000 });
        // The choice belongs to the request: again changes nothing, and with the other choice it is another request.
        expect(await staff(account, 'correction', 100_000, { fromCredit: true, request })).toMatchObject({ changed: false });
        expect(await refusal(staff(account, 'correction', 100_000, { request }))).toBe('wallet_request_reused');
        expect(await staff(account, 'refund', 40_000, { topup: id })).toMatchObject({ balance_paise: 60_000, left_paise: 60_000 });
        expect(await refund(account, id, 60_000)).toBe('accepted');
      });

      it('takes back only the free credit that is left, and only as a correction', async () => {
        const account = await fresh(), id = await pay(account, 50_000);
        const back = (paise: number) => refusal(staff(account, 'correction', paise, { fromCredit: true }));
        expect(await back(1)).toBe('wallet_free_credit_too_low');
        await staff(account, 'credit', 50_000);
        await spend(account, 70_000); // 20,000 of the free credit are used up
        expect(await back(30_001)).toBe('wallet_balance_too_low');
        await pay(account, 10_000);
        expect(await back(30_001)).toBe('wallet_free_credit_too_low');
        expect(await back(30_000)).toBe('accepted');
        expect((await limits(account))[id]).toBe(10_000);
        for (const [kind, over] of [['credit', {}], ['refund', { topup: id }]] as const)
          expect(await refusal(staff(account, kind, 100, { ...over, fromCredit: true }))).toBe('invalid_wallet_entry');
      });

      it('a worker reads both amounts of its own workspace only, and nobody else may ask', async () => {
        const account = await fresh(), other = await fresh();
        await pay(account, 50_000);
        await staff(account, 'credit', 10_000);
        const ask = (role: 'worker' | 'app' | 'platform', scope: string) =>
          run(role, scope, 'SELECT voice_wallet_free_credit($1)::int AS free, voice_wallet_refundable($1)::int AS refundable', [account]);
        expect((await ask('worker', account)).rows[0]).toEqual({ free: 10_000, refundable: 50_000 });
        expect((await ask('worker', other)).rows[0]).toEqual({ free: 0, refundable: null });
        for (const role of ['app', 'platform'] as const) expect(await outcome(ask(role, account))).toBe(DENIED);
      });

      it('any other correction counts like a call, so money taken after a chargeback cannot be paid back again', async () => {
        const account = await fresh(), id = await pay(account, 50_000);
        await staff(account, 'credit', 50_000);
        await staff(account, 'correction', 50_000);
        expect(await limits(account)).toEqual({ [id]: 0 });
        expect(await refund(account, id, 100)).toBe('wallet_refund_free_credit');
      });

      it('two refunds at once share one limit, also of different top-ups', async () => {
        const account = await fresh(), one = await pay(account, 30_000), two = await pay(account, 30_000);
        await staff(account, 'credit', 30_000);
        await spend(account, 30_000);
        expect(await limits(account)).toEqual({ [one]: 30_000, [two]: 30_000 });
        const both = await Promise.all([refund(account, one, 30_000), refund(account, two, 30_000)]);
        expect(both.sort()).toEqual(['accepted', 'wallet_refund_free_credit']);
        expect(await balance(account)).toBe(30_000);
      });

      it('agrees with the same rule told entry by entry, for many random histories', async () => {
        let seed = 7;
        const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
        for (let round = 0; round < 12; round++) {
          const account = await fresh();
          let money = 0, free = 0, id = '';
          for (let step = 0; step < 18; step++) {
            const paise = (1 + random(50)) * 100, what = random(5);
            if (what === 0) { await staff(account, 'credit', paise); money += paise; free += paise; }
            else if (what === 1) { id = await pay(account, paise); money += paise; }
            else if (what === 4) {
              const mine = staff(account, 'correction', paise, { fromCredit: true });
              expect(await refusal(mine)).toBe(paise > money ? 'wallet_balance_too_low' : paise > free ? 'wallet_free_credit_too_low' : 'accepted');
              if (paise <= free) { money -= paise; free -= paise; }
            } else if (money >= paise) { await (what === 2 ? spend(account, paise) : staff(account, 'correction', paise)); money -= paise; }
            free = Math.min(free, money);
          }
          const last = (await one('SELECT voice_wallet_refundable($1) AS paise', [account])).paise;
          expect([round, Number(last)]).toEqual([round, money - free]);
          if (id) expect((await limits(account))[id]).toBeLessThanOrEqual(money - free);
        }
      });
    });

    it('nothing is changed while the balance differs from its history', async () => {
      const account = randomUUID();
      await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Wallet differs',$2)", [account, ownerA]);
      try {
        await staff(account, 'credit', 1000);
        await all('ALTER TABLE voice_wallets DISABLE TRIGGER voice_wallets_balance_guard');
        try { await all('UPDATE voice_wallets SET balance_paise=900 WHERE account_id=$1', [account]); }
        finally { await all('ALTER TABLE voice_wallets ENABLE TRIGGER voice_wallets_balance_guard'); }
        for (const kind of ['credit', 'correction']) expect(await refusal(staff(account, kind, 100))).toBe('wallet_history_differs');
        expect(await balance(account)).toBe(900);
      } finally {
        await all('DELETE FROM accounts WHERE id=$1', [account]);
      }
    });

    it('a paid top-up is never hidden by orders that nobody paid', async () => {
      const account = randomUUID();
      await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Wallet orders',$2)", [account, ownerA]);
      try {
        await run('worker', account, 'INSERT INTO voice_wallets(account_id) VALUES($1)', [account]);
        const paid = await topup(account, 5000);
        await creditTopup(account, paid.id, 5000);
        await all("INSERT INTO voice_topups(account_id,credit_paise,charge_paise,status,created_at) SELECT $1, 100, 100, 'expired', now() + n * interval '1 second' FROM generate_series(1, 60) n", [account]);
        const { topups } = (await run('platform', account, 'SELECT crm_platform_voice_wallet($1) AS w', [account])).rows[0].w;
        expect(topups).toHaveLength(51);
        expect(topups.at(-1)).toMatchObject({ id: paid.id, refundable_paise: 5000 });
      } finally {
        await all('DELETE FROM accounts WHERE id=$1', [account]);
      }
    });

    it('refuses an unknown workspace, a missing reason and any other kind, and makes the wallet when there is none', async () => {
      expect(await refusal(staff(randomUUID(), 'credit', 100))).toBe('unknown_account');
      expect(await refusal(staff(A, 'credit', 100, { reason: ' short    ' }))).toBe('reason_required');
      for (const [kind, paise] of [['topup', 100], ['call', 100], ['credit', 0], ['credit', -100]] as const)
        expect(await refusal(staff(A, kind, paise)), kind).toBe('invalid_wallet_entry');
      const account = randomUUID();
      await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Wallet D',$2)", [account, ownerA]);
      try {
        expect(await staff(account, 'credit', 100)).toMatchObject({ balance_paise: 100, held_paise: 0 });
      } finally {
        await all('DELETE FROM accounts WHERE id=$1', [account]);
      }
    });

    it('shows the wallet to staff: balance, held money, history, top-ups with what is left, and that the ledger agrees', async () => {
      await setFree(B, 0);
      const paid = await topup(B, 5000);
      await creditTopup(B, paid.id, 5000);
      await staff(B, 'refund', 2000, { topup: paid.id });
      const call = randomUUID();
      await run('worker', B, HOLD, [call, 1000]);
      const wallet = (await run('platform', B, 'SELECT crm_platform_voice_wallet($1) AS w', [B])).rows[0].w;
      expect(wallet).toMatchObject({ balance_paise: 3000, held_paise: 1000, open_holds: 1, daily_cap_paise: null, monthly_cap_paise: null, matches: true });
      expect(wallet.entries.slice(0, 2)).toMatchObject([{ kind: 'refund', amount_paise: -2000, topup_id: paid.id }, { kind: 'topup', amount_paise: 5000 }]);
      // 3000 are left of it, but 1000 are held.
      expect(wallet.topups[0]).toMatchObject({ id: paid.id, status: 'paid', credit_paise: 5000, left_paise: 3000, refundable_paise: 2000, provider_order_id: paid.order });
      expect((await run('platform', B, 'SELECT crm_platform_voice_wallet($1) AS w', [randomUUID()])).rows).toEqual([{ w: null }]);
      await run('worker', B, "UPDATE voice_wallet_holds SET state='released', settled_at=now() WHERE call_id=$1", [call]);
    });
  });

  describe('price, charge and report', () => {
    const setPrice = (paise: number | null, from: Date | null, reason = REASON) =>
      run('platform', A, 'SELECT crm_platform_voice_price_set($1,$2,$3,$4) AS id', [paise, from, STAFF, reason]);

    it('a price is added by staff, may start later but never earlier, and the newest start that has come counts', async () => {
      const priceAt = async (role: 'app' | 'worker', at: Date) => Number((await run(role, A, 'SELECT crm_voice_minute_price($1) AS p', [at])).rows[0].p);
      expect(await refusal(setPrice(0, null))).toBe('invalid_voice_price');
      expect(await refusal(setPrice(null, null))).toBe('invalid_voice_price');
      expect(await refusal(setPrice(PRICE, null, 'short'))).toBe('reason_required');
      expect(await refusal(setPrice(PRICE, new Date(Date.now() - 60_000)))).toBe('voice_price_in_past');
      await setPrice(PRICE, null);
      const later = new Date(Date.now() + 86_400_000), after = new Date(later.getTime() + 1000);
      await setPrice(700, later);
      await setPrice(650, later);
      expect(await priceAt('app', new Date(Date.now() + 1000))).toBe(PRICE);
      // Two prices for one start: the one entered last.
      expect(await priceAt('worker', after)).toBe(650);
      const list = (await run('platform', A, 'SELECT * FROM crm_platform_voice_prices()')).rows.filter((r) => r.created_by_email === STAFF);
      expect(list.map((r) => [Number(r.paise), r.current])).toEqual([[650, false], [700, false], [PRICE, true]]);
      expect(await outcome(run('worker', A, 'SELECT created_by_email FROM voice_rate_cards'))).toBe(DENIED);
      for (const role of ['app', 'worker'] as const)
        for (const sql of ["INSERT INTO voice_rate_cards(item,paise,created_by_email) VALUES('pstn_minute',1,'x@y')", 'UPDATE voice_rate_cards SET paise=1', 'DELETE FROM voice_rate_cards'])
          expect(await outcome(run(role, A, sql)), sql).toBe(DENIED);
    });

    it('the charging rule: the smaller length within the limit, only when confirmed, and nothing for our own faults', async () => {
      const hour = 3_600_000;
      // confirmed: hours ago, or false for never.
      const judge = async (o: { status?: string; reason?: string | null; ended?: number | null; confirmed?: number | false; ours?: number | null; theirs?: number | null; max?: number; checked?: number | null }) => {
        const ended = o.ended === undefined ? 2 : o.ended, at = (h: number | null | undefined) => (h == null ? null : new Date(Date.now() - h * hour));
        const [row] = (await run('worker', A, 'SELECT * FROM crm_voice_call_charge($1,$2,$3,$4,$5,$6,$7,$8)', [o.status ?? 'completed', o.reason ?? 'caller_hung_up', at(ended),
          o.confirmed === false ? null : at(o.confirmed ?? 0), o.ours === undefined ? 90 : o.ours, o.theirs === undefined ? 95 : o.theirs, o.max ?? 300, at(o.checked)])).rows;
        return row.seconds === null ? row.outcome : [row.outcome, row.seconds];
      };
      expect(await judge({})).toEqual(['charge', 90]);
      expect(await judge({ theirs: 80 })).toEqual(['charge', 80]);
      expect(await judge({ theirs: null })).toEqual(['charge', 90]);
      expect(await judge({ ours: 400, theirs: 401 })).toEqual(['charge', 300]);
      expect(await judge({ ended: 0.1 })).toEqual(['charge', 90]);
      for (const status of ['ringing', 'dialing', 'in_progress']) expect(await judge({ status, ended: null })).toBe('wait');
      for (const status of ['missed', 'failed']) expect(await judge({ status })).toBe(status);
      for (const reason of ['provider_error', 'service_error', 'session_refused', 'service_never_joined']) expect(await judge({ reason }), reason).toBe('our_fault');
      // Our length is missing: a late report may still bring it for an hour after the end, and after a late confirmation.
      expect(await judge({ ours: null, ended: 0.9, confirmed: 0.9 })).toBe('wait');
      expect(await judge({ ours: null, ended: 1.1, confirmed: 1.1 })).toBe('no_length');
      expect(await judge({ ours: null, ended: 5, confirmed: 0.9 })).toBe('wait');
      expect(await judge({ ours: null, ended: 80, confirmed: 0.9 })).toBe('wait');
      expect(await judge({ ours: null, ended: 80, confirmed: 1.1 })).toBe('no_length');
      expect(await judge({ ours: 90, ended: 5, confirmed: 0.9 })).toEqual(['charge', 90]);
      expect(await judge({ ours: null, ended: 5, confirmed: false, checked: null })).toBe('wait');
      // Not confirmed: only when the records were read past the end, and after an hour.
      expect(await judge({ confirmed: false, checked: 0 })).toBe('not_confirmed');
      expect(await judge({ confirmed: false, ended: 0.9, checked: 0 })).toBe('wait');
      expect(await judge({ confirmed: false, checked: 3 })).toBe('wait');
      expect(await judge({ confirmed: false, checked: null })).toBe('wait');
      expect(await judge({ status: 'unknown', reason: 'no_word', confirmed: false, checked: null, ours: null })).toBe('wait');
      expect(await judge({ status: 'unknown', reason: 'no_word', confirmed: false, checked: null, ours: null, ended: 73 })).toBe('no_word');
    });

    it('the usage report counts per India-time day with the same rule, each reported call once, and agrees with what was charged', async () => {
      // Days no other suite uses, so the numbers are exact although the report covers every workspace.
      await all("INSERT INTO voice_rate_cards(item,paise,valid_from,created_by_email) VALUES('pstn_minute',$1,'2001-01-01T00:00:00Z',$2),('pstn_minute',1200,'2001-03-06T06:00:00Z',$2)", [PRICE, STAFF]);
      const call = async (started: string, o: Row = {}) => {
        const row: Row = { account_id: A, channel: 'pstn', direction: 'inbound', status: 'completed', livekit_call_id: randomUUID(), max_call_seconds: 300, started_at: started, answered_at: started,
          ended_at: started, duration_seconds: 100, provider_duration_seconds: 95, provider_confirmed_at: started, end_reason: 'caller_hung_up', ...o };
        const columns = Object.keys(row);
        return (await one(`INSERT INTO voice_calls(${columns.join(',')}) VALUES(${columns.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(row))).id as string;
      };
      const first = await call('2001-03-04T18:30:00Z'); // 5 March, 00:00 in India
      await call('2001-03-04T18:29:59Z'); // 4 March there
      await call('2001-03-05T10:00:00Z', { account_id: B, duration_seconds: 7, provider_duration_seconds: null });
      await call('2001-03-05T10:00:00Z', { status: 'missed', answered_at: null, duration_seconds: null });
      await call('2001-03-05T10:00:00Z', { end_reason: 'service_error' });
      const test = await call('2001-03-05T10:00:00Z', { channel: 'web_test', direction: 'inbound', provider_confirmed_at: null });
      const second = await call('2001-03-06T10:00:00Z', { duration_seconds: 59, provider_duration_seconds: 61 });
      for (const [id, heard] of [[first, 40], [test, 5]] as const)
        await all('INSERT INTO voice_call_metrics(account_id,call_id,stt_seconds,tts_characters,llm_input_tokens,llm_output_tokens) VALUES($1,$2,$3,200,3000,50)', [A, id, heard]);
      const uuids = [randomUUID(), randomUUID()];
      const receipt = (source: string, uuid: string, seconds: number | null, callId: string | null = null) =>
        all(`INSERT INTO voice_webhook_receipts(source,dedupe_key,call_uuid,direction,initiated_at,ended_at,duration_seconds,call_id) VALUES($1,$2,$3,'inbound','2001-03-05T10:00:00Z','2001-03-05T10:05:00Z',$4,$5)`,
          [source, randomBytes(32).toString('hex'), uuid, seconds, callId]);
      try {
        await receipt('webhook', uuids[0], 95, first);
        await receipt('record', uuids[0], 95, first);
        await receipt('record', uuids[1], 61);
        // The note our own app leaves for a removed call is not the phone company's word.
        await receipt('record', test, null, test);
        const report = async (from: string, to: string) => (await run('platform', A,
          "SELECT to_char(day,'YYYY-MM-DD') AS on_day, u.* FROM crm_platform_voice_usage($1,$2) u", [from, to])).rows
          .map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'day').map(([k, v]) => [k, k === 'on_day' || k === 'not_charged' ? v : Number(v)])));
        const days = await report('2001-03-04', '2001-03-07');
        expect(days.map((d) => d.on_day)).toEqual(['2001-03-04', '2001-03-05', '2001-03-06', '2001-03-07']);
        expect(days[0]).toMatchObject({ calls: 1, chargeable_seconds: 95, cost_paise: 950, provider_calls: 0 });
        expect(days[1]).toEqual({ on_day: '2001-03-05', calls: 4, other_calls: 1, our_seconds: 207, provider_calls: 2, provider_seconds: 156, provider_minutes: 4,
          chargeable_calls: 2, chargeable_seconds: 102, cost_paise: 950 + 70, unpriced_calls: 0, not_charged: { missed: 1, our_fault: 1 }, charged_calls: 0, charged_seconds: 0, charged_paise: 0,
          heard_seconds: 45, characters: 400, input_tokens: 6000, output_tokens: 100, taken_over: 0 });
        // The price that counted when the call began, rounded down once per call.
        expect(days[2]).toMatchObject({ calls: 1, chargeable_seconds: 59, cost_paise: 1180 });
        expect(days[3]).toMatchObject({ calls: 0, cost_paise: 0, not_charged: {} });
        // A hold keeps its own price, and its charge is the same number.
        await all(`INSERT INTO voice_wallet_holds(account_id,call_id,state,amount_paise,paise_per_minute,max_seconds,seconds,charged_paise,created_at,settled_at)
          VALUES($1,$2,'charged',5000,$3,300,59,59*$3::bigint/60,'2001-03-06T10:00:00Z',now())`, [A, second, PRICE]);
        const [charged] = await report('2001-03-06', '2001-03-06');
        expect(charged).toMatchObject({ chargeable_calls: 1, chargeable_seconds: 59, cost_paise: 590, charged_calls: 1, charged_seconds: 59, charged_paise: 590 });
        expect(await report('2001-01-01', '2002-01-01')).toHaveLength(93);
        expect(await report('2001-03-06', '2001-03-05')).toEqual([]);
      } finally {
        await all('DELETE FROM voice_webhook_receipts WHERE call_uuid=ANY($1::text[])', [[...uuids, test]]);
      }
    });
  });

  it('a purge takes the wallet, ledger, holds and top-ups with the workspace, although the ledger is append-only', async () => {
    const account = randomUUID();
    await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Wallet E',$2)", [account, ownerA]);
    const paid = await topup(account, 5000);
    await run('worker', account, 'INSERT INTO voice_wallets(account_id) VALUES($1)', [account]);
    await creditTopup(account, paid.id, 5000);
    await staff(account, 'refund', 1000, { topup: paid.id });
    await run('worker', account, CALL_ENTRY, [randomUUID(), -PRICE]);
    await run('worker', account, HOLD, [randomUUID(), 500]);
    expect(await outcome(pool.query('DELETE FROM voice_topups WHERE id=$1', [paid.id]))).toBe(FK);
    await all("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,purge_after) VALUES($1,'closing',now()-interval '31 days',now()-interval '1 day')", [account]);
    expect((await run('worker', account, "SELECT crm_workspace_purge_finish($1,'{}'::jsonb,0) AS refused", [account])).rows).toEqual([{ refused: null }]);
    for (const table of ['accounts WHERE id', 'voice_wallets WHERE account_id', 'voice_wallet_ledger WHERE account_id', 'voice_wallet_holds WHERE account_id', 'voice_topups WHERE account_id'])
      expect((await one(`SELECT count(*)::int AS n FROM ${table}=$1`, [account])).n, table).toBe(0);
    await all('DELETE FROM workspace_purges WHERE account_id=$1', [account]);
  });

  it('each function runs for its own role only', async () => {
    const { rows } = await pool.query(`SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
        ARRAY(SELECT r FROM unnest(ARRAY['app','auth','worker','platform']) r WHERE has_function_privilege('bodhinox_' || r, p.oid, 'EXECUTE')) AS roles,
        has_function_privilege('public', p.oid, 'EXECUTE') AS everyone
      FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND (p.proname LIKE 'voice\\_wallet%' OR p.proname IN ('crm_voice_minute_price','crm_voice_call_charge',
        'crm_voice_topup_for_order','crm_accounts_with_open_voice_holds','crm_platform_voice_price_set','crm_platform_voice_prices','crm_platform_voice_usage')
        OR p.proname LIKE 'crm\\_platform\\_voice\\_wallet%') ORDER BY 1`);
    const common = { config: ['search_path=public, pg_temp'], everyone: false };
    const platform = { ...common, definer: true, roles: ['platform'] }, worker = { ...common, definer: true, roles: ['worker'] }, trigger = { ...common, definer: false, roles: [] };
    expect(rows).toEqual([
      { name: 'crm_accounts_with_open_voice_holds', ...worker },
      { name: 'crm_platform_voice_price_set', ...platform },
      { name: 'crm_platform_voice_prices', ...platform },
      { name: 'crm_platform_voice_usage', ...platform },
      { name: 'crm_platform_voice_wallet', ...platform },
      { name: 'crm_platform_voice_wallet_entry', ...platform },
      { name: 'crm_voice_call_charge', ...worker, definer: false },
      { name: 'crm_voice_minute_price', ...common, definer: false, roles: ['app', 'worker'] },
      { name: 'crm_voice_topup_for_order', ...worker },
      { name: 'voice_wallet_free_credit', ...worker, definer: false },
      { name: 'voice_wallet_holds_guard', ...trigger },
      { name: 'voice_wallet_ledger_append_only', ...trigger },
      { name: 'voice_wallet_ledger_apply', ...trigger, definer: true },
      { name: 'voice_wallet_refundable', ...worker, definer: false },
      { name: 'voice_wallets_balance_guard', ...trigger },
    ]);
  });
});
