// ca3-b on PostgreSQL, through the code of every part: the whole life of a customer's phone number. Asked for, checked by us and the phone company,
// added, connected, live, a call paid once, unpaid, paid again, given back, and rented again. The steps run in order, each on what the one before
// it left. The phone company is replaced; the prices are invented.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { creditTopup } from '@/lib/billing/voice-topups';
import { disconnectDatabases } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool } from '@/test/tenancy/fixtures';
import { finish, grantCall, inboundBody, postVoice, q, resetVoice, setUpVoice, VOICE_TEST_SECRET, VOICE_TEST_TERMS, type VoiceTenant } from '@/test/tenancy/voice';
import { runVoiceLineCheck } from './line-check';
import { currentLineRequest, requestVoiceLine } from './line-requests';
import { activateVoiceLine, addRequestedVoiceLine, connectVoiceLine, pauseVoiceLine, removeVoiceLine } from './lines';
import { persistProviderReceipts, receiptDedupeKey, type ProviderEndedCall } from './provider-receipts';
import { runVoiceStatus } from './provider-status';
import { setVoiceLineRelease, updateVoiceLine } from './settings';
import { fakeProvider } from './telephony/fake-provider';
import { acceptVoiceTerms } from './terms';
import { runVoiceRent } from './wallet/rent';
import { settleWallet } from './wallet/settle';

// The text of the calling terms is not in the repo (ca3-d1).
vi.mock('./terms-text', () => ({ callingTermsText: () => '# Invented terms' }));

const RENT = 5_000, MINUTE = 600, STAFF = `journey-${randomUUID().slice(0, 8)}@example.invalid`, REASON = 'Written by a database test';
const STAFF_PHONE = '919876543210', SUBACCOUNT = `SA${randomBytes(9).toString('hex').toUpperCase()}`, APPLICATION = `CA${randomBytes(9).toString('hex').toUpperCase()}`;
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);
const newCaller = () => `9170${randomInt(10 ** 7, 10 ** 8)}`;

describe.skipIf(!fixtureDatabaseUrls())("the whole life of a customer's phone number on PostgreSQL (ca3-b)", { timeout: 120_000 }, () => {
  const provider = fakeProvider();
  let a: VoiceTenant, accounts: string[] = [], requestId: string;
  const ctx = () => ({ accountId: a.accountId }), owner = () => ({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' as const });

  const ledger = async () => (await q<{ entry: string }>("SELECT kind || ' ' || amount_paise AS entry FROM voice_wallet_ledger WHERE account_id = $1 ORDER BY seq", [a.accountId])).map((row) => row.entry);
  const credit = (paise: number) => q("SELECT crm_platform_voice_wallet_entry($1, 'credit', $2, NULL, $3, $4, $5)", [a.accountId, paise, randomUUID(), STAFF, REASON]);
  /** The customer's request, taken up by our staff. */
  async function ask(label: string): Promise<string> {
    const asked = await requestVoiceLine(owner(), { label, legal_name: 'Example Traders', document_type: 'gst', area: null });
    expect(asked.stage).toBe('requested');
    await q("SELECT crm_platform_voice_line_request_set($1, 'checking', NULL, $2, $3)", [asked.id, STAFF, REASON]);
    return asked.id;
  }
  const checked = async () => { await runVoiceLineCheck(a.accountId, undefined, provider); return (await currentLineRequest(owner()))?.status; };
  const add = () => addRequestedVoiceLine(ctx(), { requestId, phoneNumber: a.number, sipTrunkId: a.trunk }, provider);
  const ring = async (caller = newCaller()) => (await postVoice('inbound', inboundBody(a, { caller_number: `+${caller}` }))).body;
  /** An answered call, from the ring to our service's last word. */
  async function talk(caller = newCaller()): Promise<string> {
    const call = await grantCall(a, { caller_number: `+${caller}` });
    expect((await postVoice('finish', finish({ answered_at_ms: Date.now(), duration_seconds: 60 }), call.token)).status).toBe(200);
    return call.callId;
  }
  /** The phone company's report of a call to the number, and what became of it after its last look. */
  async function report(change: Pick<ProviderEndedCall, 'initiatedAt' | 'endedAt'> & Partial<ProviderEndedCall>): Promise<string> {
    const call: ProviderEndedCall = { callUuid: randomUUID(), direction: 'inbound', lineNumber: a.number, callerNumber: null, answeredAt: null, durationSeconds: 0,
      hangupCode: 4000, hangupSource: 'customer', ...change };
    await persistProviderReceipts('record', [call]);
    const key = receiptDedupeKey('record', call.callUuid);
    const [{ id }] = await q<{ id: string }>('SELECT id::text FROM voice_webhook_receipts WHERE dedupe_key = $1', [key]);
    for (let look = 0; look <= 4; look += 1) await runVoiceStatus({ receiptId: id, look });
    await q("DELETE FROM jobs WHERE type = 'voice.status' AND lane_key = $1", [`voice:${call.callUuid}`]);
    return (await q<{ outcome: string }>('SELECT outcome FROM voice_webhook_receipts WHERE id = $1', [id]))[0].outcome;
  }
  /** As if time had passed: the month became due `days` ago. The paid one ends there: a shift by days would overlap where months differ in length. */
  async function unpaidFor(days: number) {
    const db = await fixtureOwnerPool().connect();
    try {
      await db.query('BEGIN');
      await db.query('SET LOCAL session_replication_role = replica'); // The ledger is append-only.
      await db.query("UPDATE voice_lines SET rent_paid_to = (now() AT TIME ZONE 'Asia/Kolkata')::date - $2::int WHERE id = $1", [a.lineId, days]);
      await db.query(`UPDATE voice_wallet_ledger e SET period_start = m.start, entry_key = 'rent:' || e.line_id || ':' || m.start
        FROM (SELECT (rent_paid_to - interval '1 month')::date AS start FROM voice_lines WHERE id = $1) m WHERE e.line_id = $1 AND e.kind = 'rent'`, [a.lineId]);
      await db.query('COMMIT');
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  }

  beforeAll(async () => {
    for (const [name, value] of Object.entries({
      VOICE_INTERNAL_SECRET: VOICE_TEST_SECRET, VOICE_INTERNAL_SECRET_NEXT: '', VOICE_AGENT_ENABLED: 'true', AI_ENABLED: 'true', VOICE_WALLET_ENABLED: 'true', VOICE_LINES_ENABLED: 'true',
      VOICE_TERMS_VERSION: VOICE_TEST_TERMS,
      VOICE_MAX_LIVE_CALLS: '500', VOICE_MAX_LIVE_CALLS_PER_WORKSPACE: '500',
    })) vi.stubEnv(name, value);
    const pair = await createTenantPair({ label: 'voicejourney' });
    accounts = [pair.a.accountId, pair.b.accountId];
    a = await setUpVoice(pair.a);
    await resetVoice([a]);
    // It has an agent, but no line yet.
    await q('DELETE FROM voice_lines WHERE id = $1', [a.lineId]);
    await q('SELECT crm_platform_voice_price_set($1, NULL, $2, $3)', [MINUTE, STAFF, REASON]);
    await q("INSERT INTO voice_rate_cards(item, paise, valid_from, created_by_email) VALUES('number_month', $1, now() - interval '90 days', $2)", [RENT, STAFF]);
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await q('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]);
    await q('DELETE FROM voice_webhook_receipts WHERE line_id IN (SELECT id FROM voice_lines WHERE account_id = ANY($1::uuid[]))', [accounts]);
    await q('DELETE FROM billing_reconciliation_items WHERE account_id = ANY($1::uuid[])', [accounts]);
    if (accounts.length) await cleanupTenants(accounts);
    await closeFixture();
    await disconnectDatabases();
  });

  it('1. the customer asks for a number, and it is approved once the phone company accepted the application', async () => {
    requestId = await ask('Front desk');
    await q('SELECT crm_platform_voice_provider_link($1, $2, $3, $4, $5)', [a.accountId, SUBACCOUNT, APPLICATION, STAFF, REASON]);
    provider.applications.set(`${SUBACCOUNT}/${APPLICATION}`, 'submitted');
    expect(await checked()).toBe('checking');
    provider.applications.set(`${SUBACCOUNT}/${APPLICATION}`, 'accepted');
    expect(await checked()).toBe('approved');
  });

  it('2. the number is added, and gives no call to anybody before it is connected', async () => {
    provider.numbers.set(a.number, SUBACCOUNT);
    a.lineId = (await add()).id;
    expect(await currentLineRequest(owner())).toBeNull();
    expect(await ring()).toEqual({ error: 'line_unknown' });
  });

  it('3. a test call finds nobody, the next one hears the message, and the line goes live only with the terms accepted and the first month paid', async () => {
    await q("UPDATE voice_lines SET created_at = now() - interval '2 hours' WHERE id = $1", [a.lineId]);
    await report({ initiatedAt: ago(1_500), endedAt: ago(1_480) });
    const tests = { lineId: a.lineId, directSipRefusedAt: ago(1_700), callRangAt: ago(1_500) };
    await connectVoiceLine(ctx(), tests, provider);

    const caller = newCaller();
    expect(await ring(caller)).toMatchObject({ error: 'line_paused', fallback: { mode: 'message' } });
    await q("UPDATE voice_calls SET started_at = $2, ended_at = $2, last_event_at = $2 WHERE line_id = $1", [a.lineId, ago(300)]);
    expect(await report({ callerNumber: caller, initiatedAt: ago(302), answeredAt: ago(299), endedAt: ago(282), durationSeconds: 17 })).toBe('matched');

    const activate = () => activateVoiceLine(ctx(), { ...tests, agentId: a.agentId, fallbackHeardAt: ago(300) }, provider);
    await expect(activate()).rejects.toMatchObject({ code: 'terms_not_accepted' });
    await acceptVoiceTerms(owner(), VOICE_TEST_TERMS);
    await expect(activate()).rejects.toMatchObject({ code: 'rent_unpaid' });
    await credit(RENT + 5_000);
    expect(await activate()).toMatchObject({ rent: 'paid' });
    expect(await ledger()).toEqual([`credit ${RENT + 5_000}`, `rent ${-RENT}`]);
  });

  it('4. an answered call is confirmed by the phone company and paid once', async () => {
    const caller = newCaller(), callId = await talk(caller);
    await q('UPDATE voice_calls SET started_at = $2, answered_at = $3, ended_at = $4, last_event_at = $4 WHERE id = $1', [callId, ago(130), ago(124), ago(64)]);
    expect(await report({ callerNumber: caller, initiatedAt: ago(132), answeredAt: ago(125), endedAt: ago(64), durationSeconds: 61 })).toBe('matched');
    for (let run = 0; run < 2; run += 1) await settleWallet(a.accountId);
    expect((await ledger()).slice(2)).toEqual([`call ${-MINUTE}`]);
  });

  it('5. unpaid, it works for 7 days; then callers hear the message, and the staff phone does not ring', async () => {
    await updateVoiceLine(owner(), a.lineId, { fallback: 'forward', forward_number: STAFF_PHONE });
    await q('UPDATE voice_lines SET forward_allowed_number = $2 WHERE id = $1', [a.lineId, STAFF_PHONE]);
    await unpaidFor(6);
    await runVoiceRent(a.accountId);
    await talk();
    await unpaidFor(7);
    await runVoiceRent(a.accountId);
    expect(await ring()).toMatchObject({ error: 'rent_due', fallback: { mode: 'message', transfer_to: null } });
    expect((await ledger()).filter((entry) => entry.startsWith('rent'))).toHaveLength(1);
  });

  it('6. a top-up pays the month and brings the AI back at once', async () => {
    const id = randomUUID(), code = id.replaceAll('-', '').slice(0, 14);
    await q("INSERT INTO voice_topups(id, account_id, credit_paise, charge_paise, status, provider_order_id) VALUES($1, $2, 10000, 11800, 'created', $3)", [id, a.accountId, `order_${code}`]);
    expect(await creditTopup(a.accountId, id, { id: `pay_${code}`, amountMinor: 11_800, refundedMinor: 0, currency: 'INR' })).toBe('credited');
    const jobs = await q<Job>("DELETE FROM jobs WHERE type = 'voice.rent' AND tenant_id = $1 RETURNING *", [a.accountId]);
    expect(jobs).toHaveLength(1);
    await handleJob(jobs[0]);
    expect((await ledger()).slice(-2)).toEqual(['topup 10000', `rent ${-RENT}`]);
    await talk();
  });

  it('7. the owner gives the number back: it works until we remove it, and we are told to give it back to the phone company', async () => {
    await setVoiceLineRelease(owner(), a.lineId, a.number.slice(-4));
    await talk();
    await pauseVoiceLine(ctx(), a.lineId);
    await removeVoiceLine(ctx(), a.lineId);
    expect(await ring()).toEqual({ error: 'line_unknown' });
    expect((await q<{ kind: string }>("SELECT kind FROM billing_reconciliation_items WHERE account_id = $1 AND kind LIKE 'line%'", [a.accountId])).map((item) => item.kind)).toEqual(['line_left']);
  });

  it('8. a new request needs no new application, and can bring the same number back as a new line', async () => {
    requestId = await ask('Second desk');
    expect(await checked()).toBe('approved');
    const again = await add();
    expect(again).toMatchObject({ status: 'pending' });
    expect(again.id).not.toBe(a.lineId);
  });
});
