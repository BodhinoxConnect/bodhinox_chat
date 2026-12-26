// ca3-b on PostgreSQL through the real worker role, route and jobs: the monthly price of a phone number. One charge per line and month whatever runs at
// once or again, only from free money, never below zero; the days of grace, their end and the way back; no price or switch, no rent and no debt later;
// and another workspace's line. The prices are invented.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelWorkspaceDeletion } from '@/lib/account/deletion';
import type { AuthContext } from '@/lib/auth/session';
import { istDay } from '@/lib/billing/reconciliation';
import { creditTopup } from '@/lib/billing/voice-topups';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { runWorkspacePurge } from '@/lib/privacy/workspace-purge';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { acceptTerms, finish, grantCall, inboundBody, postVoice, q, resetVoice, setUpVoice, VOICE_TEST_SECRET, VOICE_TEST_TERMS, type VoiceTenant } from '@/test/tenancy/voice';
import en from '../../../../messages/en.json';
import { activateVoiceLine, pauseVoiceLine } from '../lines';
import { RENT_GRACE_DAYS, resetVoiceRentScheduleForTests, rentRefusal, runVoiceRent, scheduleVoiceRent, takeRent } from './rent';
import { settleWallet } from './settle';
import { getWallet, walletEntries } from './view';

// The text of the calling terms is not in the repo (ca3-d1).
vi.mock('../terms-text', () => ({ callingTermsText: () => '# Invented terms' }));

const RENT = 5_000, MINUTE = 600, STAFF = `rent-${randomUUID().slice(0, 8)}@example.invalid`, REASON = 'Written by a database test';
const noon = (day: string) => new Date(`${day}T06:30:00Z`);
/** A day in India, `days` from today. */
const day = (days = 0) => istDay(new Date(Date.now() + days * 86_400_000));
const prices = {
  drop: () => q('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]),
  minute: () => q('SELECT crm_platform_voice_price_set($1, NULL, $2, $3)', [MINUTE, STAFF, REASON]),
  /** Written directly: staff cannot set a price in the past. From before every fixed date here. */
  number: (paise = RENT, from = '2026-01-01') => q("INSERT INTO voice_rate_cards(item, paise, valid_from, created_by_email) VALUES('number_month', $1, $2::date::timestamp AT TIME ZONE 'Asia/Kolkata', $3)", [paise, from, STAFF]),
};
const staff = (t: TenantFixture, kind: string, paise: number, topup: string | null = null) =>
  q('SELECT crm_platform_voice_wallet_entry($1, $2, $3, $4, $5, $6, $7)', [t.accountId, kind, paise, topup, randomUUID(), STAFF, REASON]);
const money = async (t: TenantFixture) => (await q<{ balance: number; ledger: number; held: number }>(`SELECT
    COALESCE((SELECT balance_paise FROM voice_wallets WHERE account_id = $1), 0)::int AS balance,
    COALESCE((SELECT sum(amount_paise) FROM voice_wallet_ledger WHERE account_id = $1), 0)::int AS ledger,
    COALESCE((SELECT sum(amount_paise) FROM voice_wallet_holds WHERE account_id = $1 AND state = 'open'), 0)::int AS held`, [t.accountId]))[0];
const rents = (t: TenantFixture, lineId?: string) => q<{ start: string; paise: number }>(`SELECT period_start::text AS start, amount_paise::int AS paise FROM voice_wallet_ledger
  WHERE account_id = $1 AND kind = 'rent' AND ($2::uuid IS NULL OR line_id = $2::uuid) ORDER BY seq`, [t.accountId, lineId ?? null]);
const paidTo = async (lineId: string) => (await q<{ d: string | null }>('SELECT rent_paid_to::text AS d FROM voice_lines WHERE id = $1', [lineId]))[0].d;
const setPaidTo = (lineId: string, date: string | null) => q('UPDATE voice_lines SET rent_paid_to = $2::date WHERE id = $1', [lineId, date]);
const hold = async (t: TenantFixture, paise: number) => (await q<{ id: string }>(`INSERT INTO voice_wallet_holds(account_id, call_id, amount_paise, paise_per_minute, max_seconds)
  VALUES($1, $2, $3, 600, 300) RETURNING id::text`, [t.accountId, randomUUID(), paise]))[0].id;
const addLine = async (t: VoiceTenant, status = 'active') => (await q<{ id: string }>(`INSERT INTO voice_lines(account_id, label, phone_number, sip_trunk_id, status, agent_id)
  VALUES($1, 'Second desk', $2, $3, $4, $5) RETURNING id::text`, [t.accountId, `9180${randomInt(10 ** 7, 10 ** 8)}`, `ST_${randomBytes(6).toString('hex')}`, status, t.agentId]))[0].id;
/** The kinds of the notices in the app, each once per owner and admin, with one email job. */
async function told(t: TenantFixture): Promise<string[]> {
  const bell = await q<{ key: string; members: number }>(`SELECT dedupe_key AS key, count(*)::int AS members FROM notifications
    WHERE account_id = $1 AND dedupe_key LIKE 'billing:voice-rent-%' GROUP BY dedupe_key ORDER BY min(created_at), dedupe_key`, [t.accountId]);
  for (const row of bell) expect(row.members).toBe(2);
  const mails = await q<{ key: string }>("SELECT payload->>'dedupeKey' AS key FROM jobs WHERE type = 'billing.email' AND tenant_id = $1 AND dedupe_key LIKE '%:voice-rent-%'", [t.accountId]);
  expect(mails.map((row) => `billing:${row.key}`).sort()).toEqual(bell.map((row) => row.key).sort());
  return bell.map((row) => row.key.replace(/^billing:voice-rent-(\w+):.*$/, '$1'));
}
const items = (t: TenantFixture) => q<{ source_ref: string; detail: Record<string, unknown> }>(
  "SELECT source_ref, detail FROM billing_reconciliation_items WHERE account_id = $1 AND kind = 'line_rent_unpaid'", [t.accountId]);
/** Runs the waiting voice.rent jobs of a workspace as the worker does. */
async function runJobs(t: TenantFixture): Promise<string[]> {
  const jobs = await q<Job & { dedupe_key: string }>("DELETE FROM jobs WHERE type = 'voice.rent' AND tenant_id = $1 RETURNING *", [t.accountId]);
  for (const job of jobs) await handleJob(job);
  return jobs.map((job) => job.dedupe_key);
}
/** An order that can still be paid. */
async function order(t: TenantFixture, credit: number): Promise<string> {
  const id = randomUUID();
  await q("INSERT INTO voice_topups(id, account_id, credit_paise, charge_paise, status, provider_order_id) VALUES($1, $2, $3, $4, 'created', $5)",
    [id, t.accountId, credit, credit * 1.18, `order_${id.slice(0, 13).replace('-', '')}`]);
  return id;
}
const pay = async (t: TenantFixture, topupId: string) => {
  const [{ charge }] = await q<{ charge: number }>('SELECT charge_paise::int AS charge FROM voice_topups WHERE id = $1', [topupId]);
  return creditTopup(t.accountId, topupId, { id: `pay_${topupId.slice(0, 13).replace('-', '')}`, amountMinor: charge, refundedMinor: 0, currency: 'INR' });
};
/** The sub-account at the phone company that has the number of each line that was asked for. */
const subaccounts = new Map<string, string>();
/** The workspace asked for this line, which staff have added and connected, and whose message was heard. */
async function requested(t: VoiceTenant, lineId: string) {
  const [{ id }] = await q<{ id: string }>(`INSERT INTO voice_line_requests(account_id, label, legal_name, document_type, emergency_ack_at, not_regulated_at)
    VALUES($1, 'Desk', 'Example Ltd', 'gst', now(), now()) RETURNING id::text`, [t.accountId]);
  for (const step of ['checking', 'approved']) await q('UPDATE voice_line_requests SET status = $2 WHERE id = $1', [id, step]);
  await q("UPDATE voice_line_requests SET status = 'connected', line_id = $2 WHERE id = $1", [id, lineId]);
  const [sub, application] = ['SA', 'CA'].map((start) => `${start}${randomBytes(9).toString('hex').toUpperCase()}`);
  await q("INSERT INTO voice_provider_accounts(account_id, subaccount_id, compliance_id, kyc_status) VALUES($1, $2, $3, 'accepted')", [t.accountId, sub, application]);
  subaccounts.set(lineId, sub);
  await q("UPDATE voice_lines SET status = 'paused' WHERE id = $1", [lineId]);
  await q(`INSERT INTO voice_calls(account_id, channel, direction, status, line_id, livekit_call_id, max_call_seconds, ended_at, end_reason, fallback)
    VALUES($1, 'pstn', 'inbound', 'missed', $2, $3, 300, now(), 'line_paused', 'message')`, [t.accountId, lineId, `SCL_${randomUUID()}`]);
}
/** The phone company's record that activation needs. */
const tested = (lineId: string) => q(`INSERT INTO voice_webhook_receipts(source, dedupe_key, call_uuid, direction, line_number, initiated_at, ended_at, duration_seconds, outcome, processed_at, line_id)
  SELECT 'record', $2, $3, 'inbound', phone_number, now() - interval '31 minutes', now() - interval '30 minutes', 0, 'not_active', now(), id FROM voice_lines WHERE id = $1`,
[lineId, randomBytes(32).toString('hex'), randomUUID()]);
const activate = (t: VoiceTenant, lineId = t.lineId) => activateVoiceLine({ accountId: t.accountId },
  { lineId, agentId: t.agentId, directSipRefusedAt: new Date(Date.now() - 3_600_000), callRangAt: new Date(Date.now() - 1_800_000),
    ...(subaccounts.has(lineId) && { fallbackHeardAt: new Date() }) },
  { kyc: async () => 'not_found', number: async () => ({ subaccountId: subaccounts.get(lineId) ?? null }) });
const status = async (lineId: string) => (await q<{ status: string }>('SELECT status FROM voice_lines WHERE id = $1', [lineId]))[0].status;

/** An open transaction of another connection. Rolled back at the end, unless the work committed it. */
async function meanwhile<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await fixtureOwnerPool().connect();
  try {
    await db.query('BEGIN');
    return await work(db);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}
const lockWaits = (atLeast: number) => vi.waitFor(async () => {
  expect((await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).length).toBeGreaterThanOrEqual(atLeast);
}, { timeout: 4_000, interval: 20 });

it('the customer reads the real days of grace', () => {
  expect(en.Voice.lines.rent.unpaid).toContain(`${RENT_GRACE_DAYS} days after this date`);
});

describe.skipIf(!fixtureDatabaseUrls())('the monthly price of a phone number on PostgreSQL (ca3-b)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant;
  const all = () => [a.accountId, b.accountId];
  const closing = (due = "now() + interval '30 days'", asked = "now() - interval '31 days'") => q(`INSERT INTO account_lifecycle(account_id, status, deletion_requested_at, purge_after)
    VALUES($1, 'closing', ${asked}, ${due})`, [a.accountId]);
  const cancelled = () => q('DELETE FROM account_lifecycle WHERE account_id = $1', [a.accountId]);

  // New workspaces each time: a ledger cannot be emptied.
  beforeEach(async () => {
    for (const [name, value] of Object.entries({
      VOICE_INTERNAL_SECRET: VOICE_TEST_SECRET, VOICE_INTERNAL_SECRET_NEXT: '', VOICE_AGENT_ENABLED: 'true', AI_ENABLED: 'true', VOICE_WALLET_ENABLED: 'true', VOICE_LINES_ENABLED: 'true',
      VOICE_TERMS_VERSION: VOICE_TEST_TERMS,
      VOICE_MAX_LIVE_CALLS: '500', VOICE_MAX_LIVE_CALLS_PER_WORKSPACE: '500',
    })) vi.stubEnv(name, value);
    const pair = await createTenantPair({ label: 'voicerent' });
    [a, b] = [await setUpVoice(pair.a), await setUpVoice(pair.b)];
    await resetVoice([a, b]);
    for (const t of [a, b]) await acceptTerms(t);
    await prices.drop();
    await prices.minute();
    await prices.number();
  }, 60_000);
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const t of [a, b]) {
      const { balance, ledger, held } = await money(t);
      expect(balance).toBe(ledger);
      expect(balance).toBeGreaterThanOrEqual(held);
    }
    await q('DELETE FROM voice_webhook_receipts WHERE line_id IN (SELECT id FROM voice_lines WHERE account_id = ANY($1::uuid[]))', [all()]);
    await q('DELETE FROM billing_reconciliation_items WHERE account_id = ANY($1::uuid[])', [all()]);
    await cleanupTenants(all());
  });
  afterAll(async () => {
    await prices.drop();
    await closeFixture();
    await disconnectDatabases();
  });

  describe('the month', () => {
    it('is taken on its first day, once, and keeps its day of the month through short months', async () => {
      await staff(a, 'credit', 10 * RENT);
      const short = await addLine(a);
      await setPaidTo(a.lineId, '2027-01-31');
      await setPaidTo(short, '2027-02-28');
      await runVoiceRent(a.accountId, undefined, noon('2027-01-30'));
      expect(await rents(a)).toEqual([]);
      const seen: (string | null)[] = [];
      for (const today of ['2027-01-31', '2027-02-28', '2027-03-28', '2027-03-31', '2027-04-28', '2027-04-30']) {
        for (let run = 0; run < 2; run += 1) await runVoiceRent(a.accountId, undefined, noon(today));
        seen.push(await paidTo(a.lineId));
      }
      expect(seen).toEqual(['2027-02-28', '2027-03-31', '2027-03-31', '2027-04-30', '2027-04-30', '2027-05-31']);
      expect((await rents(a, a.lineId)).map((row) => row.start)).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
      // Began on the 28th itself: it stays there.
      expect((await rents(a, short)).map((row) => row.start)).toEqual(['2027-02-28', '2027-03-28', '2027-04-28']);
      expect(await money(a)).toMatchObject({ balance: 3 * RENT });
    });

    it('begins at midnight in India', async () => {
      await staff(a, 'credit', RENT);
      await setPaidTo(a.lineId, '2027-03-10');
      await runVoiceRent(a.accountId, undefined, new Date('2027-03-09T18:29:00Z'));
      expect(await rents(a)).toEqual([]);
      await runVoiceRent(a.accountId, undefined, new Date('2027-03-09T18:31:00Z'));
      expect(await rents(a)).toEqual([{ start: '2027-03-10', paise: -RENT }]);
    });

    it('costs the price of the day it began, also when the run is late and the price has changed since', async () => {
      await staff(a, 'credit', 20 * RENT);
      await prices.number(RENT + 1_000, day(-2));
      const [second, third] = [await addLine(a), await addLine(a)];
      await setPaidTo(a.lineId, day(-3));
      await setPaidTo(second, day(-2));
      // Paid after the days of grace: its month begins 7 days ago.
      await setPaidTo(third, day(-40));
      await runVoiceRent(a.accountId);
      expect([await rents(a, a.lineId), await rents(a, second), await rents(a, third)]).toEqual([
        [{ start: day(-3), paise: -RENT }], [{ start: day(-2), paise: -RENT - 1_000 }], [{ start: day(-7), paise: -RENT }]]);
    });

    it('a first price, set by staff during a day, counts from the next day on', async () => {
      await staff(a, 'credit', RENT);
      await prices.drop();
      await prices.minute();
      await setPaidTo(a.lineId, day(-3));
      await q('SELECT crm_platform_voice_number_price_set($1, NULL, $2, $3)', [RENT, STAFF, REASON]);
      await runVoiceRent(a.accountId);
      expect([await rents(a), await paidTo(a.lineId), await told(a)]).toEqual([[], day(), []]);
      // The next day's first run moves the date on, the second one takes the month.
      for (let run = 0; run < 2; run += 1) await runVoiceRent(a.accountId, undefined, noon(day(1)));
      expect(await rents(a)).toEqual([{ start: day(1), paise: -RENT }]);
    });

    it('three runs at once, and a run after a date that was set back, charge it once', async () => {
      await staff(a, 'credit', 10 * RENT);
      await setPaidTo(a.lineId, day());
      await Promise.all([1, 2, 3].map(() => runVoiceRent(a.accountId)));
      const next = await paidTo(a.lineId);
      expect(await rents(a)).toEqual([{ start: day(), paise: -RENT }]);
      await setPaidTo(a.lineId, day());
      await runVoiceRent(a.accountId);
      expect(await rents(a)).toHaveLength(1);
      expect(await paidTo(a.lineId)).toBe(next);
    });

    it('a run that dies between two lines, or fails on one, is made good by the next', async () => {
      await staff(a, 'credit', 10 * RENT);
      const second = await addLine(a);
      for (const id of [a.lineId, second]) await setPaidTo(id, day());
      let lines = 0;
      await expect(runVoiceRent(a.accountId, () => { lines += 1; if (lines === 2) throw new Error('lease lost'); })).rejects.toThrow('lease lost');
      expect(await rents(a)).toHaveLength(1);
      await runVoiceRent(a.accountId);
      expect((await rents(a, a.lineId)).length + (await rents(a, second)).length).toBe(2);
      expect(await rents(a)).toHaveLength(2);

      // A date inside a paid month: the database refuses it, the other line is paid all the same, and the job is reported as failed.
      const third = await addLine(a);
      await setPaidTo(a.lineId, day(-1));
      await setPaidTo(third, day());
      await expect(runVoiceRent(a.accountId)).rejects.toThrow(/voice_rent_overlap/);
      expect(await rents(a, a.lineId)).toHaveLength(1);
      expect(await rents(a, third)).toHaveLength(1);
    });

    it('is queued for a workspace once an hour, also with the switches off, and runs in it alone', async () => {
      await staff(a, 'credit', RENT);
      await staff(b, 'credit', RENT);
      await setPaidTo(a.lineId, day());
      const queued = async (now: number) => {
        resetVoiceRentScheduleForTests();
        await scheduleVoiceRent(now);
        return (await q('SELECT 1 FROM jobs WHERE type = $1 AND tenant_id = ANY($2::uuid[])', ['voice.rent', all()])).length;
      };
      const now = Date.now();
      expect([await queued(now), await queued(now), await queued(now + 3_600_000)]).toEqual([1, 1, 2]);
      vi.stubEnv('VOICE_LINES_ENABLED', '');
      vi.stubEnv('VOICE_WALLET_ENABLED', '');
      expect(await queued(now + 7_200_000)).toBe(3);
      vi.stubEnv('VOICE_LINES_ENABLED', 'true');
      vi.stubEnv('VOICE_WALLET_ENABLED', 'true');
      await setPaidTo(b.lineId, day());
      expect(await runJobs(a)).toHaveLength(3);
      expect([await rents(a), await rents(b)]).toEqual([[{ start: day(), paise: -RENT }], []]);
    });
  });

  describe('only free money', () => {
    it('never what is held for a call, and never the last paisa it does not have', async () => {
      await staff(a, 'credit', 2 * RENT);
      const held = await hold(a, RENT + 1);
      await setPaidTo(a.lineId, day());
      await runVoiceRent(a.accountId);
      // There is enough, so nobody is asked for more yet.
      expect([await rents(a), await paidTo(a.lineId), await told(a)]).toEqual([[], day(), []]);
      expect(await money(a)).toEqual({ balance: 2 * RENT, ledger: 2 * RENT, held: RENT + 1 });
      await q("UPDATE voice_wallet_holds SET state = 'released', settled_at = now(), reason = 'missed' WHERE id = $1", [held]);
      await hold(a, RENT);
      await runVoiceRent(a.accountId);
      expect(await rents(a)).toHaveLength(1);
      expect(await money(a)).toEqual({ balance: RENT, ledger: RENT, held: RENT });
    });

    it('money that is taken for a call while the run waits is not free any more', async () => {
      await staff(a, 'credit', RENT);
      await setPaidTo(a.lineId, day());
      await meanwhile(async (db) => {
        await db.query('SELECT 1 FROM voice_wallets WHERE account_id = $1 FOR UPDATE', [a.accountId]);
        const run = runVoiceRent(a.accountId);
        await lockWaits(1);
        await db.query('INSERT INTO voice_wallet_holds(account_id, call_id, amount_paise, paise_per_minute, max_seconds) VALUES($1, $2, 1, 600, 300)', [a.accountId, randomUUID()]);
        await db.query('COMMIT');
        await run;
      });
      expect([await rents(a), await paidTo(a.lineId), await told(a)]).toEqual([[], day(), []]);
      // Before the calls stop we always say so.
      await setPaidTo(a.lineId, day(-5));
      await runVoiceRent(a.accountId);
      expect(await told(a)).toEqual([]);
      await setPaidTo(a.lineId, day(-6));
      await runVoiceRent(a.accountId);
      expect(await told(a)).toEqual(['last']);
    });

    it('two lines and money for one: one is paid, whatever runs at once', async () => {
      await staff(a, 'credit', 2 * RENT - 1);
      const second = await addLine(a);
      for (const id of [a.lineId, second]) await setPaidTo(id, day());
      await Promise.all([1, 2, 3].map(() => runVoiceRent(a.accountId)));
      expect(await rents(a)).toHaveLength(1);
      expect(await money(a)).toMatchObject({ balance: RENT - 1 });
    });
  });

  it.each<[string, () => Promise<unknown>, () => Promise<unknown>]>([
    ['the numbers are switched off', async () => vi.stubEnv('VOICE_LINES_ENABLED', ''), async () => vi.stubEnv('VOICE_LINES_ENABLED', 'true')],
    ['the balance is switched off', async () => vi.stubEnv('VOICE_WALLET_ENABLED', ''), async () => vi.stubEnv('VOICE_WALLET_ENABLED', 'true')],
    ['numbers have no price', async () => { await prices.drop(); await prices.minute(); }, () => prices.number()],
    ['calls have no price, so nobody can add money', async () => { await prices.drop(); await prices.number(); }, prices.minute],
    ['numbers have no price in a workspace that is being deleted', async () => { await closing(); await prices.drop(); await prices.minute(); }, async () => { await cancelled(); await prices.number(); }],
    ['it is the demo workspace', () => q('UPDATE accounts SET is_demo = true WHERE id = $1', [a.accountId]), () => q('UPDATE accounts SET is_demo = false WHERE id = $1', [a.accountId])],
  ])('while %s there is no rent and no notice, and that time is never charged later', async (_why, off, on) => {
    await staff(a, 'credit', 10 * RENT);
    await setPaidTo(a.lineId, day(-60));
    await off();
    expect(await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => rentRefusal(tx, a.accountId, a.lineId), getWorkerPrisma())).toBeNull();
    await runVoiceRent(a.accountId);
    expect([await rents(a), await paidTo(a.lineId), await told(a), await items(a)]).toEqual([[], day(), [], []]);
    await on();
    await runVoiceRent(a.accountId);
    expect(await rents(a)).toEqual([{ start: day(), paise: -RENT }]);
  });

  describe('a workspace that is being deleted', () => {
    const now = "now()", refusal = () => withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => rentRefusal(tx, a.accountId, a.lineId), getWorkerPrisma());
    const runs = async (times = 3) => { for (let i = 0; i < times; i += 1) await runVoiceRent(a.accountId); };

    it('an unpaid month stays due through a cancelled deletion, also through a second one', async () => {
      await setPaidTo(a.lineId, day(-6));
      for (let round = 0; round < 2; round += 1) {
        await closing(undefined, now);
        await runs();
        expect([await paidTo(a.lineId), await refusal()]).toEqual([day(-6), null]);
        await cancelled();
        await runs();
        expect(await paidTo(a.lineId)).toBe(day(-6));
      }
      expect(await told(a)).toEqual(['last']);
      // The days of grace ended meanwhile: refused, and paid like any late month.
      await setPaidTo(a.lineId, day(-12));
      await closing(undefined, "now() - interval '6 days'");
      await staff(a, 'credit', 10 * RENT);
      await runs();
      expect([await rents(a), await paidTo(a.lineId), await refusal()]).toEqual([[], day(-12), null]);
      await cancelled();
      expect(await refusal()).toBe('rent_due');
      await runs();
      expect([await rents(a), await refusal()]).toEqual([[{ start: day(-7), paise: -RENT }], null]);
    });

    it('a month that was not due yet when the deletion was asked for: that time is free', async () => {
      await staff(a, 'credit', 10 * RENT);
      await setPaidTo(a.lineId, day(-9));
      await closing(undefined, "now() - interval '10 days'");
      await runs();
      expect([await rents(a), await paidTo(a.lineId), await refusal()]).toEqual([[], day(), null]);
      await cancelled();
      expect(await refusal()).toBeNull();
      await runs();
      expect(await rents(a)).toEqual([{ start: day(), paise: -RENT }]);
    });

    it.each([['before', '18:29', '2027-03-12'], ['after', '18:31', '2027-03-10']])('the due day begins at midnight in India: a deletion asked for just %s it', async (_when, time, kept) => {
      await setPaidTo(a.lineId, '2027-03-10');
      await closing(undefined, `'2027-03-09T${time}:00Z'`);
      await runVoiceRent(a.accountId, undefined, noon('2027-03-12'));
      expect(await paidTo(a.lineId)).toBe(kept);
    });

    it.each([2, 3])('a deletion that is cancelled while a run looks at the line: the month stays due (before reading %i of the state)', async (reading) => {
      await staff(a, 'credit', RENT);
      await setPaidTo(a.lineId, day(-6));
      await closing(undefined, now);
      const result = await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => {
        let readings = 0;
        const query = async (sql: TemplateStringsArray, ...values: unknown[]) => {
          if (sql.join('').includes('account_lifecycle') && (readings += 1) === reading) await cancelled();
          return tx.$queryRaw(sql, ...values);
        };
        const watched = new Proxy(tx, { get: (target, key) => (key === '$queryRaw' ? query : Reflect.get(target, key)) }) as TenantTransaction;
        return takeRent(watched, a.accountId, a.lineId, day(-6));
      }, getWorkerPrisma());
      expect([result, await paidTo(a.lineId), await q('SELECT 1 FROM account_lifecycle WHERE account_id = $1', [a.accountId])]).toEqual(['none', day(-6), []]);
      await runs();
      expect(await rents(a)).toEqual([{ start: day(-6), paise: -RENT }]);
    });

    describe('cancelling it', () => {
      const cancel = () => cancelWorkspaceDeletion({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' } as AuthContext);
      const again = async () => { await q('DELETE FROM account_lifecycle WHERE account_id = $1', [a.accountId]); await closing(undefined, "now() - interval '10 days'"); };

      it('pays a month that was due at once: calls are accepted again, and it is charged once', async () => {
        await staff(a, 'credit', 10 * RENT);
        await setPaidTo(a.lineId, day(-10));
        await again();
        await runs();
        await cancel();
        expect(await refusal()).toBe('rent_due');
        expect(await runJobs(a)).toEqual([expect.stringMatching(/^voice-rent:cancelled:[0-9a-f-]{36}$/)]);
        await grantCall(a);
        await runs();
        expect(await rents(a)).toEqual([{ start: day(-7), paise: -RENT }]);
        // Nothing waits any more.
        await again();
        await cancel();
        expect(await runJobs(a)).toEqual([]);
      });

      it('has a job of its own each time, none while a switch is off, and never fails because of it', async () => {
        await setPaidTo(a.lineId, day(-10));
        const keys: string[] = [];
        for (let time = 0; time < 2; time += 1) { await again(); await cancel(); keys.push(...await runJobs(a)); }
        expect(new Set(keys).size).toBe(2);
        for (const name of ['VOICE_LINES_ENABLED', 'VOICE_WALLET_ENABLED', 'VOICE_AGENT_ENABLED']) {
          vi.stubEnv(name, '');
          await again();
          await cancel();
          expect(await runJobs(a), name).toEqual([]);
          vi.stubEnv(name, 'true');
        }
        await again();
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(getWorkerPrisma(), '$transaction').mockRejectedValueOnce(new TypeError('private text'));
        expect(await cancel()).toMatchObject({ status: 'active' });
        expect(log.mock.calls).toEqual([[expect.any(String), 'TypeError']]);
        expect(await runJobs(a)).toEqual([]);
      });
    });

    it('the demo workspace owes nothing afterwards', async () => {
      await q('UPDATE accounts SET is_demo = true WHERE id = $1', [a.accountId]);
      await setPaidTo(a.lineId, day(-6));
      await closing(undefined, now);
      await runs();
      expect(await paidTo(a.lineId)).toBe(day());
    });
  });

  describe('too little money', () => {
    const at = async (days: number, times = 2) => { await setPaidTo(a.lineId, day(-days)); for (let i = 0; i < times; i += 1) await runVoiceRent(a.accountId); };
    const ring = async () => { const { status: code, body } = await postVoice('inbound', inboundBody(a)); return code === 200 ? 'granted' : body; };

    it('tells owners and admins 3 days before, on the day and on the 7th day, each once, and staff after 30 days', async () => {
      const due = '2027-05-10', on = (today: string) => runVoiceRent(a.accountId, undefined, noon(today));
      await setPaidTo(a.lineId, due);
      const seen: string[][] = [];
      for (const today of ['2027-05-06', '2027-05-07', '2027-05-09', '2027-05-10', '2027-05-15', '2027-05-16', '2027-06-08']) {
        await Promise.all([on(today), on(today)]);
        seen.push(await told(a));
      }
      expect(seen.map((kinds) => kinds.length)).toEqual([0, 1, 1, 2, 2, 3, 3]);
      expect(seen.at(-1)).toEqual(['soon', 'due', 'last']);
      expect(await items(a)).toEqual([]);
      for (let run = 0; run < 2; run += 1) await on('2027-06-09');
      expect(await items(a)).toEqual([{ source_ref: `${a.lineId}:${due}`, detail: { line_id: a.lineId, last4: a.number.slice(-4), unpaid_since: due, to_do: expect.any(String) } }]);
      expect([await paidTo(a.lineId), await rents(a), await told(b)]).toEqual([due, [], []]);
      const texts = await q<{ title: string; body: string }>("SELECT DISTINCT ON (dedupe_key) title, body FROM notifications WHERE account_id = $1 AND dedupe_key LIKE 'billing:voice-rent-%' ORDER BY dedupe_key", [a.accountId]);
      // due, last, soon
      for (const [i, date] of ['17 May 2027', '17 May 2027', '10 May 2027'].entries()) {
        expect(texts[i].body).toContain(date);
        expect(texts[i].body).toContain(a.number.slice(-4));
        expect(texts[i].body).not.toContain(a.number);
      }
    });

    it('says nothing 3 days before when there is enough, also when a call holds it', async () => {
      await staff(a, 'credit', RENT);
      await hold(a, RENT);
      await at(-3);
      expect([await told(a), await rents(a)]).toEqual([[], []]);
    });

    it.each<[string, () => Promise<unknown>]>([
      ['billing', () => q("INSERT INTO account_subscriptions(account_id, plan_id, status) VALUES($1, 'basic', 'suspended') ON CONFLICT (account_id) DO UPDATE SET status = 'suspended'", [a.accountId])],
      ['staff', () => q("INSERT INTO account_lifecycle(account_id, status, suspended_at, suspend_reason, suspended_by_email) VALUES($1, 'admin_suspended', now(), 'Test', 'ops@example.invalid')", [a.accountId])],
    ])('a workspace stopped by %s cannot add money: it is asked for it only afterwards, and is still told before the calls stop', async (_by, stop) => {
      await stop();
      await at(-3);
      await at(0);
      expect(await told(a)).toEqual([]);
      await q("UPDATE account_subscriptions SET status = 'active' WHERE account_id = $1", [a.accountId]);
      await q('DELETE FROM account_lifecycle WHERE account_id = $1', [a.accountId]);
      await at(0);
      expect(await told(a)).toEqual(['due']);
      await stop();
      await at(6);
      expect(await told(a)).toEqual(['due', 'last']);
    });

    it('the line works for 7 days, then callers hear the message and are never forwarded, also on a paused line; a top-up brings it back at once', async () => {
      await staff(a, 'credit', RENT - 1);
      await q("UPDATE voice_lines SET fallback = 'forward', forward_number = '919876543210', forward_allowed_number = '919876543210' WHERE id = $1", [a.lineId]);
      await at(6);
      expect(await ring()).toBe('granted');
      await q("UPDATE voice_wallet_holds SET state = 'released', settled_at = now(), reason = 'missed' WHERE account_id = $1 AND state = 'open'", [a.accountId]);
      await q("UPDATE voice_lines SET status = 'paused' WHERE id = $1", [a.lineId]);
      expect(await ring()).toMatchObject({ error: 'line_paused', fallback: { mode: 'forward' } });

      await at(7);
      expect(await ring()).toMatchObject({ error: 'line_paused', fallback: { mode: 'message', transfer_to: null } });
      await q("UPDATE voice_lines SET status = 'active' WHERE id = $1", [a.lineId]);
      expect(await ring()).toMatchObject({ error: 'rent_due', fallback: { mode: 'message', transfer_to: null } });
      expect(await q("SELECT 1 FROM voice_calls WHERE account_id = $1 AND end_reason = 'rent_due' AND status = 'missed'", [a.accountId])).toHaveLength(1);
      // As before while the switch is off.
      vi.stubEnv('VOICE_LINES_ENABLED', '');
      expect(await ring()).toBe('granted');
      await q("UPDATE voice_wallet_holds SET state = 'released', settled_at = now(), reason = 'missed' WHERE account_id = $1 AND state = 'open'", [a.accountId]);
      vi.stubEnv('VOICE_LINES_ENABLED', 'true');

      await q("DELETE FROM jobs WHERE type = 'voice.rent'");
      const topup = await order(a, 10_000);
      expect(await pay(a, topup)).toBe('credited');
      expect(await pay(a, topup)).toBe('already_credited');
      expect(await runJobs(a)).toEqual([`voice-rent:topup:${topup}`]);
      expect(await rents(a)).toEqual([{ start: day(-7), paise: -RENT }]);
      expect(await ring()).toBe('granted');
      // Nothing waits any more: money alone queues no job.
      await pay(a, await order(a, 10_000));
      expect(await runJobs(a)).toEqual([]);
    });

    it('paid after the days of grace: the month begins 7 days before the payment, and never inside a paid one', async () => {
      await staff(a, 'credit', RENT);
      await setPaidTo(a.lineId, '2026-11-02');
      await runVoiceRent(a.accountId, undefined, noon('2026-11-02'));
      const lines: Record<string, string> = {};
      // Due on 2 December, with the day it is paid on.
      for (const paid of ['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-26', '2027-03-07']) {
        lines[paid] = await addLine(a);
        await setPaidTo(lines[paid], '2026-12-02');
      }
      await runVoiceRent(a.accountId, undefined, noon('2026-12-26'));
      expect(await rents(a)).toHaveLength(1);
      await staff(a, 'credit', 20 * RENT);
      const pays = async (lineId: string, today: string) => {
        await withTenant({ accountId: a.accountId, role: 'owner' }, async (tx) => takeRent(tx, a.accountId, lineId, await paidTo(lineId), noon(today)), getWorkerPrisma());
        return [(await rents(a, lineId)).at(-1)!.start, await paidTo(lineId)];
      };
      expect(await Promise.all(Object.entries(lines).map(([paid, id]) => pays(id, paid)))).toEqual([
        ['2026-12-02', '2027-01-02'], ['2026-12-02', '2027-01-02'], ['2026-12-03', '2027-01-03'], ['2026-12-19', '2027-01-19'], ['2027-02-28', '2027-03-28']]);
      // The line that paid November, and its months after a late one.
      expect(await pays(a.lineId, '2026-12-26')).toEqual(['2026-12-19', '2027-01-19']);
      expect(await pays(a.lineId, '2027-02-07')).toEqual(['2027-01-31', '2027-02-28']);
      expect(await pays(a.lineId, '2027-02-28')).toEqual(['2027-02-28', '2027-03-31']);
      expect(await rents(a, a.lineId)).toHaveLength(4);
    });
  });

  describe('activating a line', () => {
    beforeEach(async () => {
      await q("UPDATE voice_lines SET status = 'pending' WHERE id = $1", [a.lineId]);
      await tested(a.lineId);
    });

    it('takes the first month with it, or neither happens', async () => {
      await requested(a, a.lineId);
      await staff(a, 'credit', RENT - 1);
      await expect(activate(a)).rejects.toMatchObject({ code: 'rent_unpaid' });
      expect([await status(a.lineId), await paidTo(a.lineId), await rents(a)]).toEqual(['paused', null, []]);
      expect(await q("SELECT 1 FROM audit_logs WHERE account_id = $1 AND action = 'voice.line.activated'", [a.accountId])).toEqual([]);
      await staff(a, 'credit', 1);
      await activate(a);
      expect([await status(a.lineId), await rents(a), await money(a)]).toEqual(['active', [{ start: day(), paise: -RENT }], { balance: 0, ledger: 0, held: 0 }]);
      expect((await paidTo(a.lineId))! > day(26)).toBe(true);
      // Paused and back within the paid month: nothing more.
      await pauseVoiceLine({ accountId: a.accountId }, a.lineId);
      await activate(a);
      expect(await rents(a)).toHaveLength(1);
    });

    it('a paused line that is due comes back without money only within its days of grace', async () => {
      await requested(a, a.lineId);
      await setPaidTo(a.lineId, day(-7));
      await expect(activate(a)).rejects.toMatchObject({ code: 'rent_unpaid' });
      await setPaidTo(a.lineId, day(-6));
      await activate(a);
      expect([await status(a.lineId), await paidTo(a.lineId), await rents(a)]).toEqual(['active', day(-6), []]);
    });

    it('our own line pays none; one that was asked for while numbers have no price pays from the day they have one', async () => {
      await activate(a);
      expect([await status(a.lineId), await paidTo(a.lineId)]).toEqual(['active', null]);
      await runVoiceRent(a.accountId);
      expect(await paidTo(a.lineId)).toBeNull();

      await prices.drop();
      await prices.minute();
      const second = await addLine(a, 'pending');
      await requested(a, second);
      await tested(second);
      await activate(a, second);
      expect([await status(second), await paidTo(second), await rents(a)]).toEqual(['active', day(), []]);
      await prices.number();
      await staff(a, 'credit', RENT);
      await runVoiceRent(a.accountId);
      expect(await rents(a, second)).toEqual([{ start: day(), paise: -RENT }]);
    });
  });

  it('another workspace cannot pay for, charge, stop or see a line, and its history names no other', async () => {
    await staff(a, 'credit', 10 * RENT);
    await staff(b, 'credit', 10 * RENT);
    await setPaidTo(a.lineId, day(-7));
    const asB = <T>(work: Parameters<typeof withTenant<T>>[1]) => withTenant({ accountId: b.accountId, role: 'owner' }, work, getWorkerPrisma());
    await runVoiceRent(b.accountId);
    await expect(asB((tx) => takeRent(tx, b.accountId, a.lineId, null))).rejects.toThrow(/voice_rent_line/);
    await expect(asB((tx) => takeRent(tx, a.accountId, a.lineId, day()))).resolves.toBe('unpaid');
    expect(await asB((tx) => rentRefusal(tx, a.accountId, a.lineId))).toBeNull();
    expect(await asB((tx) => rentRefusal(tx, b.accountId, a.lineId))).toBeNull();
    expect([await rents(a), await rents(b), await paidTo(a.lineId)]).toEqual([[], [], day(-7)]);

    await runVoiceRent(a.accountId);
    const member = (t: VoiceTenant) => ({ accountId: t.accountId, userId: t.users.owner.userId, role: 'owner' as const });
    expect((await walletEntries(member(a), null))?.entries[0]).toMatchObject({ kind: 'rent', amount_paise: -RENT, call_id: null, seconds: null, last4: a.number.slice(-4), month: day(-7) });
    expect((await walletEntries(member(b), null))?.entries.map((entry) => entry.kind)).toEqual(['credit']);
    expect(await getWallet(member(a))).toMatchObject({ number_rent: true });
    vi.stubEnv('VOICE_LINES_ENABLED', '');
    expect(await getWallet(member(a))).toMatchObject({ number_rent: false });
  });

  describe('at the same time', () => {
    it('rent, activating, settling, a refund, a top-up and a new call: no deadlock, each month once, and what is held stays', async () => {
      const first = await order(a, 40_000);
      await pay(a, first);
      const ended = await grantCall(a), running = await grantCall(a);
      expect((await postVoice('finish', finish({ answered_at_ms: Date.now(), duration_seconds: 60 }), ended.token)).status).toBe(200);
      await q('UPDATE voice_calls SET provider_confirmed_at = now(), provider_duration_seconds = 60 WHERE id = $1', [ended.callId]);
      const kept = () => q("SELECT state, amount_paise::int FROM voice_wallet_holds WHERE call_id = $1", [running.callId]);
      const before = await kept();
      const second = await addLine(a, 'pending'), later = await order(a, 10_000);
      await requested(a, second);
      await tested(second);
      await setPaidTo(a.lineId, day());
      const work = await meanwhile(async (db) => {
        // Everyone meets at the wallet.
        await db.query('SELECT 1 FROM voice_wallets WHERE account_id = $1 FOR UPDATE', [a.accountId]);
        const all = Promise.allSettled([runVoiceRent(a.accountId), activate(a, second), settleWallet(a.accountId), staff(a, 'refund', 2_000, first), pay(a, later), runVoiceRent(a.accountId)]);
        await lockWaits(4);
        await db.query('COMMIT');
        return all;
      });
      expect(work.filter((result) => result.status === 'rejected')).toEqual([]);
      expect([await rents(a, a.lineId), await rents(a, second)]).toEqual([[{ start: day(), paise: -RENT }], [{ start: day(), paise: -RENT }]]);
      expect(await kept()).toEqual(before);
      expect((await money(a)).balance).toBe(40_000 - 2 * RENT - MINUTE - 2_000 + 10_000);
      // Again from the start, without anybody in the way.
      await Promise.all([runVoiceRent(a.accountId), settleWallet(a.accountId), activate(a, second).catch(() => null), grantCall(a), runVoiceRent(a.accountId)]);
      expect(await rents(a)).toHaveLength(2);
    });

    it('rent and a call want the last money: one of them gets it', async () => {
      await staff(a, 'credit', RENT + 100);
      await setPaidTo(a.lineId, day());
      const [, reply] = await meanwhile(async (db) => {
        await db.query('SELECT 1 FROM voice_wallets WHERE account_id = $1 FOR UPDATE', [a.accountId]);
        const both = Promise.all([runVoiceRent(a.accountId), postVoice('inbound', inboundBody(a))]);
        await lockWaits(2);
        await db.query('COMMIT');
        return both;
      });
      expect([(await rents(a)).length, reply.status]).toEqual(reply.status === 200 ? [0, 200] : [1, 409]);
    });

    it('rent and activating wait for the workspace first, without holding the line that a purge needs next', async () => {
      await staff(a, 'credit', 10 * RENT);
      const second = await addLine(a, 'pending');
      await requested(a, second);
      await tested(second);
      await setPaidTo(a.lineId, day());
      const done = await meanwhile(async (db) => {
        await db.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [a.accountId]);
        const both = Promise.all([runVoiceRent(a.accountId), activate(a, second)]);
        await lockWaits(2);
        await db.query('SELECT 1 FROM voice_lines WHERE account_id = $1 FOR UPDATE NOWAIT', [a.accountId]);
        await db.query('COMMIT');
        return both;
      });
      expect(done).toHaveLength(2);
      expect(await rents(a)).toHaveLength(2);
    });

    it('a purge: no deadlock, and nothing is left', async () => {
      await staff(a, 'credit', 10 * RENT);
      const second = await addLine(a, 'pending');
      await requested(a, second);
      await tested(second);
      await setPaidTo(a.lineId, day());
      await closing("now() - interval '1 day'");
      vi.spyOn(console, 'info').mockImplementation(() => {});
      const purge = await meanwhile(async (db) => {
        await db.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [a.accountId]);
        const all = Promise.allSettled([runWorkspacePurge(a.accountId, { WORKSPACE_PURGE_ENABLED: 'true' }), runVoiceRent(a.accountId), activate(a, second), runVoiceRent(a.accountId)]);
        await lockWaits(3);
        await db.query('COMMIT');
        return all;
      });
      expect(purge[0]).toMatchObject({ status: 'fulfilled', value: { state: 'purged' } });
      for (const result of [purge[1], purge[3]]) expect(result.status).toBe('fulfilled');
      expect(JSON.stringify(purge.map((r) => (r.status === 'rejected' ? String(r.reason) : '')))).not.toMatch(/deadlock|40P01/);
      for (const table of ['voice_lines', 'voice_wallets', 'voice_wallet_ledger']) expect(await q(`SELECT 1 FROM ${table} WHERE account_id = $1`, [a.accountId]), table).toEqual([]);
      await q('DELETE FROM workspace_purges WHERE account_id = $1', [a.accountId]);
    });
  });
});
