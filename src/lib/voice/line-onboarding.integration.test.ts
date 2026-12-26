// ca3-b on PostgreSQL through the real worker role and voice route: the operator's steps for a customer's line, from the approved request to the call
// the agent answers, and the gate for calls out. The number must be in the sub-account of this very workspace, also when staff change the link while
// the phone company is asked. The phone company is the fake; every id, number and price is invented.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { istDay } from '@/lib/billing/reconciliation';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runWorkspacePurge } from '@/lib/privacy/workspace-purge';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { acceptTerms, inboundBody, postVoice, q, resetVoice, setUpVoice, VOICE_TEST_SECRET, VOICE_TEST_TERMS, type VoiceTenant } from '@/test/tenancy/voice';
import { runVoiceLineCheck } from './line-check';
import { setVoiceLineRelease } from './settings';
import {
  activateVoiceLine, addRequestedVoiceLine, allowVoiceLineForward, changeVoiceLineTrunk, connectVoiceLine, createVoiceLine, pauseVoiceLine, removeVoiceLine,
} from './lines';
import { lineOutboundRefusal } from './outbound-ready';
import { persistProviderReceipts, receiptDedupeKey } from './provider-receipts';
import { runVoiceStatus } from './provider-status';
import { fakeProvider, type FakeProvider } from './telephony/fake-provider';
import type { NumberProvider } from './telephony/provider';
import { runVoiceRent } from './wallet/rent';

// The text of the calling terms is not in the repo (ca3-d1).
const terms = vi.hoisted(() => ({ text: '# Invented terms' as string | null }));
vi.mock('./terms-text', () => ({ callingTermsText: () => terms.text }));

const RENT = 5_000, STAFF = `onboard-${randomUUID().slice(0, 8)}@example.invalid`, REASON = 'Written by a database test';
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const newId = (start: string) => `${start}${randomUUID().replaceAll('-', '').slice(0, 18).toUpperCase()}`;
const newNumber = () => `9122${String(randomInt(1e8)).padStart(8, '0')}`;
const mobile = () => `9198${String(randomInt(1e8)).padStart(8, '0')}`;
const newTrunk = () => `ST_${randomBytes(6).toString('hex')}`;

interface Customer { t: VoiceTenant; sub: string; application: string; requestId: string; number: string; trunk: string }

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

describe.skipIf(!fixtureDatabaseUrls())('a customer\'s phone line, step by step, on PostgreSQL (ca3-b)', { timeout: 120_000 }, () => {
  let a: Customer, b: Customer, plivo: FakeProvider;
  const accounts = () => [a.t.accountId, b.t.accountId];

  const link = (t: TenantFixture, sub: string | null, application: string | null) =>
    q('SELECT crm_platform_voice_provider_link($1, $2, $3, $4, $5)', [t.accountId, sub, application, STAFF, REASON]);
  const kyc = (t: TenantFixture, status: string) => q('UPDATE voice_provider_accounts SET kyc_status = $2 WHERE account_id = $1', [t.accountId, status]);
  async function request(t: TenantFixture, ...steps: string[]) {
    const [row] = await q<{ id: string }>(`INSERT INTO voice_line_requests(account_id, label, legal_name, document_type, emergency_ack_at, not_regulated_at)
      VALUES($1, 'Clinic desk', 'Test Traders', 'gst', now(), now()) RETURNING id::text`, [t.accountId]);
    for (const step of steps) await q('UPDATE voice_line_requests SET status = $2 WHERE id = $1', [row.id, step]);
    return row.id;
  }
  /** Linked, accepted, asked for, the calling terms accepted, and its number rented in its own sub-account. */
  async function customer(fixture: TenantFixture): Promise<Customer> {
    const t = await setUpVoice(fixture), sub = newId('SA'), application = newId('CA'), number = newNumber();
    await link(t, sub, application);
    await kyc(t, 'accepted');
    await acceptTerms(t);
    plivo.numbers.set(number, sub);
    return { t, sub, application, number, trunk: newTrunk(), requestId: await request(t, 'checking', 'approved') };
  }
  const add = (c: Customer, over: { requestId?: string; phoneNumber?: string; sipTrunkId?: string } = {}, provider: NumberProvider | null = plivo) =>
    addRequestedVoiceLine({ accountId: c.t.accountId }, { requestId: c.requestId, phoneNumber: c.number, sipTrunkId: c.trunk, ...over }, provider);
  /** The phone company's record of a call; not answered unless said otherwise. */
  const record = (lineId: string, over: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = { source: 'record', dedupe_key: randomBytes(32).toString('hex'), call_uuid: randomUUID(), direction: 'inbound', initiated_at: ago(31),
      ended_at: ago(30), duration_seconds: 0, outcome: 'not_active', processed_at: ago(1), ...over };
    const names = Object.keys(row);
    return q(`INSERT INTO voice_webhook_receipts(line_id, line_number, ${names.join(',')}) VALUES($1, (SELECT phone_number FROM voice_lines WHERE id = $1), ${names.map((_, i) => `$${i + 2}`).join(',')})`,
      [lineId, ...Object.values(row)]);
  };
  const connect = (c: Customer, lineId: string, over: { directSipRefusedAt?: Date; callRangAt?: Date } = {}, provider: NumberProvider | null = plivo) =>
    connectVoiceLine({ accountId: c.t.accountId }, { lineId, directSipRefusedAt: ago(60), callRangAt: ago(30), ...over }, provider);
  const activate = (c: Customer, lineId: string, over: Partial<Parameters<typeof activateVoiceLine>[1]> = {}, provider: NumberProvider | null = plivo) =>
    activateVoiceLine({ accountId: c.t.accountId }, { lineId, agentId: c.t.agentId, directSipRefusedAt: ago(60), callRangAt: ago(30), fallbackHeardAt: ago(0), ...over }, provider);
  /** A real call to the line, through the signed route. */
  const ring = async (c: Customer) =>
    (await postVoice('inbound', { ...inboundBody(c.t), dialled_number: `+${c.number}`, trunk_id: c.trunk })).body as { error?: string; fallback?: { mode: string } };
  /** Added, connected, and its message heard: only the activation is left. */
  async function heard(c: Customer) {
    const { id } = await add(c);
    await record(id);
    await connect(c, id);
    expect(await ring(c)).toMatchObject({ error: 'line_paused', fallback: { mode: 'message' } });
    return id;
  }
  const line = async (id: string) => (await q<Record<string, unknown>>(`SELECT account_id::text, label, status, sip_trunk_id AS trunk, agent_id::text AS agent,
    rent_paid_to::text AS paid_to, forward_allowed_number AS allowed, deleted_at IS NOT NULL AS removed FROM voice_lines WHERE id = $1`, [id]))[0];
  const requestOf = async (c: Customer) => (await q<{ status: string; line_id: string | null }>('SELECT status, line_id::text FROM voice_line_requests WHERE id = $1', [c.requestId]))[0];
  const audits = async (c: Customer, action: string) => q<{ resource_id: string; metadata: Record<string, unknown> }>(
    'SELECT resource_id, metadata FROM audit_logs WHERE account_id = $1 AND action = $2 ORDER BY created_at', [c.t.accountId, `voice.line.${action}`]);
  const items = (c: Customer) => q<{ source_ref: string; detail: Record<string, unknown>; status: string }>(
    "SELECT source_ref, detail, status FROM billing_reconciliation_items WHERE account_id = $1 AND kind = 'line_left' ORDER BY opened_at, source_ref", [c.t.accountId]);
  const everything = () => Promise.all(['voice_lines', 'voice_line_requests', 'voice_provider_accounts', 'audit_logs', 'voice_wallet_ledger', 'billing_reconciliation_items']
    .map((table) => q(`SELECT to_jsonb(x) AS row FROM ${table} x WHERE account_id = ANY($1::uuid[]) ORDER BY to_jsonb(x)::text`, [accounts()])));
  const refused = async (step: () => Promise<unknown>, code: string) => {
    const before = await everything();
    await expect(step(), code).rejects.toMatchObject({ code });
    expect(await everything(), code).toEqual(before);
  };
  const credit = (c: Customer, paise: number) => q("SELECT crm_platform_voice_wallet_entry($1, 'credit', $2, NULL, $3, $4, $5)", [c.t.accountId, paise, randomUUID(), STAFF, REASON]);
  async function prices() {
    await q('SELECT crm_platform_voice_price_set($1, NULL, $2, $3)', [600, STAFF, REASON]);
    await q("INSERT INTO voice_rate_cards(item, paise, valid_from, created_by_email) VALUES('number_month', $1, now() - interval '90 days', $2)", [RENT, STAFF]);
  }
  const rents = (c: Customer) => q("SELECT amount_paise::int AS paise, line_id::text FROM voice_wallet_ledger WHERE account_id = $1 AND kind = 'rent'", [c.t.accountId]);

  beforeEach(async () => {
    plivo = fakeProvider();
    terms.text = '# Invented terms';
    for (const [name, value] of Object.entries({
      VOICE_INTERNAL_SECRET: VOICE_TEST_SECRET, VOICE_INTERNAL_SECRET_NEXT: '', VOICE_AGENT_ENABLED: 'true', AI_ENABLED: 'true', VOICE_WALLET_ENABLED: 'true', VOICE_LINES_ENABLED: 'true',
      VOICE_TERMS_VERSION: VOICE_TEST_TERMS,
      VOICE_MAX_LIVE_CALLS: '500', VOICE_MAX_LIVE_CALLS_PER_WORKSPACE: '500',
    })) vi.stubEnv(name, value);
    const pair = await createTenantPair({ label: 'voiceonboard' });
    [a, b] = [await customer(pair.a), await customer(pair.b)];
    await resetVoice([a.t, b.t]);
  }, 60_000);
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await q('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]);
    await q('DELETE FROM voice_webhook_receipts WHERE line_id IN (SELECT id FROM voice_lines WHERE account_id = ANY($1::uuid[]))', [accounts()]);
    await q('DELETE FROM billing_reconciliation_items WHERE account_id = ANY($1::uuid[])', [accounts()]);
    await cleanupTenants(accounts());
  });
  afterAll(async () => { await closeFixture(); await disconnectDatabases(); });

  describe('adding it', () => {
    it('takes the label of the request, connects the two, and writes no number in the audit', async () => {
      const { id, status } = await add(a);
      expect(status).toBe('pending');
      expect(await line(id)).toEqual({ account_id: a.t.accountId, label: 'Clinic desk', status: 'pending', trunk: a.trunk, agent: null, paid_to: null, allowed: null, removed: false });
      expect(await requestOf(a)).toEqual({ status: 'connected', line_id: id });
      expect(await audits(a, 'created')).toEqual([{ resource_id: id, metadata: { via: 'operator_command', has_trunk: true, request_id: a.requestId } }]);
      expect(plivo.asked).toEqual([a.number]);
    });

    it('refuses while one condition is missing, and writes nothing', async () => {
      await refused(() => add(a, {}, null), 'provider_not_checked');
      for (const error of ['sign_in_failed', 'too_many', 'unavailable', 'bad_reply'] as const) {
        plivo.numbers.set(a.number, { error });
        await refused(() => add(a), 'provider_not_checked');
      }
      for (const place of [undefined, null, b.sub, newId('SA'), a.sub.toLowerCase()]) {
        if (place === undefined) plivo.numbers.delete(a.number); else plivo.numbers.set(a.number, place);
        await refused(() => add(a), 'number_not_in_subaccount');
      }
      plivo.numbers.set(a.number, a.sub);
      for (const status of ['unknown', 'draft', 'submitted', 'rejected', 'suspended', 'expired']) {
        await kyc(a.t, status);
        await refused(() => add(a), 'kyc_not_accepted');
      }
      await kyc(a.t, 'accepted');
      await refused(() => add(a, { requestId: randomUUID() }), 'request_not_found');
      await refused(() => add(a, { requestId: b.requestId }), 'request_not_found');
      await refused(() => add(a, { phoneNumber: '0912212345678' }), 'invalid_number');
      await refused(() => add(a, { sipTrunkId: 'a b' }), 'invalid_trunk');
      await refused(() => add(a, { sipTrunkId: a.t.trunk }), 'already_in_use');
      await refused(() => add(a, { sipTrunkId: b.t.trunk }), 'already_in_use');
      vi.stubEnv('VOICE_LINES_ENABLED', 'false');
      await refused(() => add(a), 'lines_off');
      vi.stubEnv('VOICE_LINES_ENABLED', 'true');
      await q(`UPDATE account_entitlement_overrides SET features = '{"voice_agent":false}' WHERE account_id = $1`, [a.t.accountId]);
      await expect(add(a)).rejects.toBeInstanceOf(PlanLimitError);
      await q(`UPDATE account_entitlement_overrides SET features = '{"voice_agent":true}', limits = '{"voice_lines":1}' WHERE account_id = $1`, [a.t.accountId]);
      await expect(add(a)).rejects.toBeInstanceOf(PlanLimitError);
      expect(await requestOf(a)).toEqual({ status: 'approved', line_id: null });
      await q(`UPDATE account_entitlement_overrides SET limits = '{"voice_lines":2}' WHERE account_id = $1`, [a.t.accountId]);
      await add(a);
    });

    it('needs an approved request, not one before or after it', async () => {
      const at = async (...steps: string[]) => {
        await q('DELETE FROM voice_line_requests WHERE account_id = $1', [a.t.accountId]);
        a.requestId = await request(a.t, ...steps);
      };
      for (const steps of [[], ['checking'], ['checking', 'needs_customer']]) {
        await at(...steps);
        await refused(() => add(a), 'request_not_approved');
      }
      await at('checking', 'approved');
      await q('UPDATE voice_line_requests SET cancelled_at = now() WHERE id = $1', [a.requestId]);
      await refused(() => add(a), 'request_not_approved');
    });

    it('never gives a workspace a number of another one, or of ours', async () => {
      await refused(() => add(a, { phoneNumber: b.number }), 'number_not_in_subaccount');
      const ours = newNumber();
      plivo.numbers.set(ours, null);
      await refused(() => add(b, { phoneNumber: ours }), 'number_not_in_subaccount');
    });

    it('is not for the command of our own line, which asks nobody whose number it is and lets it pay nothing', async () => {
      const ours = newNumber();
      plivo.numbers.set(ours, null);
      const own = () => createVoiceLine({ accountId: a.t.accountId }, { label: 'x', phoneNumber: ours, sipTrunkId: newTrunk() }, plivo);
      await expect(own()).rejects.toMatchObject({ code: 'request_needed', openRequest: a.requestId });
      // Linked only.
      await q('DELETE FROM voice_line_requests WHERE account_id = $1', [a.t.accountId]);
      await refused(own, 'request_needed');
      // Asked only, whatever its state.
      await link(a.t, null, null);
      a.requestId = await request(a.t);
      await refused(own, 'request_needed');
      // Neither: ours.
      await q('UPDATE voice_line_requests SET cancelled_at = now() WHERE id = $1', [a.requestId]);
      await own();
    });

    it('a customer whose request is connected still needs a new one', async () => {
      await add(a);
      await link(a.t, null, null);
      await expect(createVoiceLine({ accountId: a.t.accountId }, { label: 'x', phoneNumber: newNumber() }, plivo)).rejects.toMatchObject({ code: 'request_needed', openRequest: undefined });
    });

    it('our own line takes a number of our main account only, whatever the workspace has asked for', async () => {
      const ours = newNumber(), own = (phoneNumber: string, provider: NumberProvider | null = plivo) =>
        createVoiceLine({ accountId: a.t.accountId }, { label: 'x', phoneNumber, sipTrunkId: newTrunk() }, provider);
      plivo.numbers.set(ours, null);
      await link(a.t, null, null);
      const without = [
        () => q('DELETE FROM voice_line_requests WHERE account_id = $1', [a.t.accountId]),
        async () => { const id = await request(a.t); await q("UPDATE voice_line_requests SET status = 'rejected', reason_code = 'not_possible' WHERE id = $1", [id]); },
      ];
      for (const now of without) {
        await now();
        // The number of another customer, and one that was rented for this workspace before anybody linked it.
        for (const phone of [b.number, a.number]) await refused(() => own(phone), 'number_not_in_main_account');
      }
      await refused(() => own(newNumber()), 'number_not_in_main_account');
      await refused(() => own(ours, null), 'provider_not_checked');
      for (const error of ['sign_in_failed', 'too_many', 'unavailable', 'bad_reply'] as const) {
        plivo.numbers.set(ours, { error });
        await refused(() => own(ours), 'provider_not_checked');
      }
      plivo.numbers.set(ours, null);
      await own(ours);
    });

    it('drops the answer when staff change the link, or the approval ends, between the question and the transaction', async () => {
      const changed = async (work: () => Promise<unknown>, code: string) => {
        // Staff act while the phone company answers.
        const provider: NumberProvider = { kyc: plivo.kyc, number: async (phone) => { const found = await plivo.number(phone); await work(); return found; } };
        await expect(add(a, {}, provider), code).rejects.toMatchObject({ code });
        expect(await requestOf(a)).toEqual({ status: 'approved', line_id: null });
        expect(await q('SELECT 1 FROM voice_lines WHERE phone_number = $1', [a.number])).toEqual([]);
        await link(a.t, a.sub, a.application);
        await kyc(a.t, 'accepted');
      };
      // Accepted again at once, so that only the ids can tell.
      await changed(async () => { await link(a.t, newId('SA'), a.application); await kyc(a.t, 'accepted'); }, 'link_changed');
      await changed(async () => { await link(a.t, a.sub, newId('CA')); await kyc(a.t, 'accepted'); }, 'link_changed');
      await changed(() => link(a.t, null, null), 'link_changed');
      await changed(() => kyc(a.t, 'suspended'), 'kyc_not_accepted');
      // The sub-account goes to the other workspace, and back.
      await changed(async () => { await link(a.t, null, null); await link(b.t, a.sub, a.application); await link(b.t, b.sub, b.application); }, 'link_changed');
      await add(a);
    });

    it('waits for staff who are changing the link, and then sees the change', async () => {
      const result = await meanwhile(async (db) => {
        await db.query('SELECT crm_platform_voice_provider_link($1, $2, $3, $4, $5)', [a.t.accountId, newId('SA'), a.application, STAFF, REASON]);
        const adding = add(a).then(() => 'added', (error: { code: string }) => error.code);
        await lockWaits(1);
        await db.query('COMMIT');
        return adding;
      });
      expect(result).toBe('link_changed');
    });

    it('waits for a customer who is taking the request back, and then adds nothing', async () => {
      const result = await meanwhile(async (db) => {
        await db.query('UPDATE voice_line_requests SET cancelled_at = now() WHERE id = $1', [a.requestId]);
        const adding = add(a).then(() => 'added', (error: { code: string }) => error.code);
        await lockWaits(1);
        await db.query('COMMIT');
        return adding;
      });
      expect(result).toBe('request_not_approved');
      expect(await q('SELECT 1 FROM voice_lines WHERE phone_number = $1', [a.number])).toEqual([]);
    });

    it('a repeat after a lost answer gives the same line, and another number or trunk does not', async () => {
      const first = await add(a), before = await everything();
      expect(await add(a)).toEqual(first);
      expect(await everything()).toEqual(before);
      for (const status of ['active', 'paused']) {
        await q('UPDATE voice_lines SET status = $2 WHERE id = $1', [first.id, status]);
        expect(await add(a)).toEqual({ id: first.id, status });
      }
      const other = newNumber();
      plivo.numbers.set(other, a.sub);
      await refused(() => add(a, { phoneNumber: other }), 'request_not_approved');
      await refused(() => add(a, { sipTrunkId: newTrunk() }), 'request_not_approved');
      await removeVoiceLine({ accountId: a.t.accountId }, first.id);
      await refused(() => add(a), 'request_not_approved');
    });

    it('two operators at once: one line, and the second number is refused', async () => {
      const [one, two] = await Promise.all([add(a), add(a)]);
      expect(one).toEqual(two);
      expect(await audits(a, 'created')).toHaveLength(1);
      const other = newNumber();
      plivo.numbers.set(other, b.sub);
      const results = await Promise.allSettled([add(b), add(b, { phoneNumber: other, sipTrunkId: newTrunk() })]);
      expect(results.map((r) => (r.status === 'rejected' ? r.reason.code : 'added')).sort()).toEqual(['added', 'request_not_approved']);
      expect(await q('SELECT 1 FROM voice_lines WHERE phone_number = ANY($1::text[])', [[b.number, other]])).toHaveLength(1);
    });
  });

  describe('connecting and activating it', () => {
    it('goes live only after its message was heard: refused, message, agent', async () => {
      const { id } = await add(a);
      expect(await ring(a)).toEqual({ error: 'line_unknown' });
      await refused(() => connect(a, id), 'no_unanswered_record');
      await record(id);
      await refused(() => activate(a, id), 'not_connected');
      await q(`UPDATE account_entitlement_overrides SET features = '{"voice_agent":false}' WHERE account_id = $1`, [a.t.accountId]);
      await expect(connect(a, id)).rejects.toBeInstanceOf(PlanLimitError);
      expect((await line(id)).status).toBe('pending');
      await q(`UPDATE account_entitlement_overrides SET features = '{"voice_agent":true}' WHERE account_id = $1`, [a.t.accountId]);
      await connect(a, id);
      await connect(a, id);
      expect(await audits(a, 'connected')).toHaveLength(1);
      expect((await line(id)).status).toBe('paused');
      // Nobody has called it yet.
      await refused(() => activate(a, id), 'no_fallback_test');
      expect(await ring(a)).toMatchObject({ error: 'line_paused', fallback: { mode: 'message' } });
      await refused(() => activate(a, id, { fallbackHeardAt: undefined }), 'no_fallback_test');
      await refused(() => activate(a, id, { fallbackHeardAt: ago(15) }), 'no_fallback_test');
      const at = (when: string) => q(`UPDATE voice_calls SET started_at = ${when} WHERE line_id = $1`, [id]);
      await at("now() - interval '3 days'");
      await refused(() => activate(a, id), 'no_fallback_test');
      await at('ended_at');
      // No price is set: nothing to take.
      expect(await activate(a, id)).toEqual({ rent: 'none', releaseRequested: false });
      expect(await line(id)).toMatchObject({ status: 'active', agent: a.t.agentId, paid_to: istDay(new Date()) });
      expect(Object.keys((await audits(a, 'activated'))[0].metadata).sort()).toEqual(['call_rang_at', 'direct_sip_refused_at', 'fallback_heard_at', 'via']);
      expect(await ring(a)).toHaveProperty('token');
      await refused(() => connect(a, id), 'wrong_status');
    });

    it('a refused call without a fallback, or on another line, is no test', async () => {
      const { id } = await add(a);
      await record(id);
      await connect(a, id);
      await ring(a);
      await q('UPDATE voice_calls SET fallback = NULL WHERE line_id = $1', [id]);
      await q("UPDATE voice_lines SET status = 'paused' WHERE id = $1", [a.t.lineId]);
      expect((await postVoice('inbound', inboundBody(a.t))).body).toMatchObject({ fallback: { mode: 'message' } });
      await refused(() => activate(a, id), 'no_fallback_test');
    });

    it('asks the phone company again at both steps, and compares the link again', async () => {
      const { id } = await add(a);
      await record(id);
      const both = async (step: (provider: NumberProvider | null) => Promise<unknown>) => {
        await refused(() => step(null), 'provider_not_checked');
        plivo.numbers.set(a.number, { error: 'unavailable' });
        await refused(() => step(plivo), 'provider_not_checked');
        for (const place of [b.sub, null]) {
          plivo.numbers.set(a.number, place);
          await refused(() => step(plivo), 'number_not_in_subaccount');
        }
        plivo.numbers.set(a.number, a.sub);
        await kyc(a.t, 'suspended');
        await refused(() => step(plivo), 'kyc_not_accepted');
        await kyc(a.t, 'accepted');
        const was = await line(id);
        const relinking: NumberProvider = { kyc: plivo.kyc, number: async () => { await link(a.t, a.sub, newId('CA')); await kyc(a.t, 'accepted'); return { subaccountId: a.sub }; } };
        await expect(step(relinking)).rejects.toMatchObject({ code: 'link_changed' });
        expect(await line(id)).toEqual(was);
        await link(a.t, a.sub, a.application);
        await kyc(a.t, 'accepted');
        vi.stubEnv('VOICE_LINES_ENABLED', 'false');
        await refused(() => step(plivo), 'lines_off');
        vi.stubEnv('VOICE_LINES_ENABLED', 'true');
        await step(plivo);
      };
      await both((provider) => connect(a, id, {}, provider));
      await ring(a);
      await both((provider) => activate(a, id, {}, provider));
    });

    it('takes the first month with it, or stays paused', async () => {
      await prices();
      const id = await heard(a);
      await credit(a, RENT - 1);
      await refused(() => activate(a, id), 'rent_unpaid');
      await credit(a, 1);
      expect(await activate(a, id)).toMatchObject({ rent: 'paid' });
      expect((await line(id)).status).toBe('active');
      expect(await rents(a)).toEqual([{ paise: -RENT, line_id: id }]);
      // Run again after a lost answer: no second month.
      await refused(() => activate(a, id), 'wrong_status');
    });

    it('needs the calling terms, accepted by its owner in the version that counts now, and the answer about the sector, before any money is taken (ca3-d1)', async () => {
      await prices();
      await credit(a, 3 * RENT);
      const id = await heard(a);
      const sector = (at: string) => q(`UPDATE voice_line_requests SET not_regulated_at = ${at} WHERE id = $1`, [a.requestId]);
      // refused() compares the ledger, the line and the audit too.
      for (const version of ['', ' ', 'two words', 'x'.repeat(41)]) {
        vi.stubEnv('VOICE_TERMS_VERSION', version);
        await refused(() => activate(a, id), 'terms_not_ready');
      }
      vi.stubEnv('VOICE_TERMS_VERSION', VOICE_TEST_TERMS);
      terms.text = null;
      await refused(() => activate(a, id), 'terms_not_ready');
      terms.text = '# Invented terms';
      await q('DELETE FROM voice_terms_acceptances WHERE account_id = $1', [a.t.accountId]);
      // The other workspace has accepted this version, and this one an older version.
      await acceptTerms(a.t, 'test-0');
      await refused(() => activate(a, id), 'terms_not_accepted');
      await acceptTerms(a.t);
      await sector('NULL');
      await refused(() => activate(a, id), 'sector_not_answered');
      await sector('now()');
      expect(await activate(a, id)).toMatchObject({ rent: 'paid' });
      expect(await rents(a)).toHaveLength(1);
    });

    it('the answer about the sector belongs to one request: the next one of the same workspace needs its own (ca3-d1)', async () => {
      await removeVoiceLine({ accountId: a.t.accountId }, await heard(a));
      a.requestId = await request(a.t, 'checking', 'approved');
      await q('UPDATE voice_line_requests SET not_regulated_at = NULL WHERE id = $1', [a.requestId]);
      const id = await heard(a);
      expect(await q("SELECT 1 FROM voice_line_requests WHERE account_id = $1 AND status = 'connected' AND not_regulated_at IS NOT NULL", [a.t.accountId])).toHaveLength(1);
      await refused(() => activate(a, id), 'sector_not_answered');
    });

    it('a new version of the terms stops no active line: it takes calls and pays, and only the next activation needs the new acceptance (ca3-d1)', async () => {
      plivo.applications.set(`${a.sub}/${a.application}`, 'accepted');
      const id = await heard(a);
      // Not charged yet: there is no price before the new version comes.
      await activate(a, id);
      await prices();
      await credit(a, 3 * RENT);
      for (const version of ['test-2', '']) {
        vi.stubEnv('VOICE_TERMS_VERSION', version);
        await runVoiceRent(a.t.accountId);
        await runVoiceLineCheck(a.t.accountId, undefined, plivo);
        expect((await line(id)).status).toBe('active');
        expect(await rents(a)).toHaveLength(1);
        expect(await ring(a)).toHaveProperty('token');
      }
      vi.stubEnv('VOICE_TERMS_VERSION', 'test-2');
      await pauseVoiceLine({ accountId: a.t.accountId }, id);
      await refused(() => activate(a, id), 'terms_not_accepted');
      await acceptTerms(a.t, 'test-2');
      await activate(a, id);
      expect((await line(id)).status).toBe('active');
    });

    it('is not activated where a switch is off: it would not pay, or an overdue one would get new days of grace', async () => {
      await prices();
      await credit(a, RENT);
      const id = await heard(a);
      const off = async (code: string, name: string) => {
        vi.stubEnv(name, '');
        await refused(() => activate(a, id), code);
        vi.stubEnv(name, 'true');
      };
      const each = async () => { await off('lines_off', 'VOICE_LINES_ENABLED'); await off('wallet_off', 'VOICE_WALLET_ENABLED'); await off('wallet_off', 'VOICE_AGENT_ENABLED'); };
      await each();
      await q("UPDATE voice_lines SET rent_paid_to = current_date - 9 WHERE id = $1", [id]);
      await each();
      // One that already pays counts too when its request is gone.
      await q('DELETE FROM voice_line_requests WHERE account_id = $1', [a.t.accountId]);
      await each();
      // Nor does it go live without its answer about the sector (ca3-d1).
      await refused(() => activate(a, id), 'sector_not_answered');
      const again = await request(a.t, 'checking', 'approved');
      await q("UPDATE voice_line_requests SET status = 'connected', line_id = $2 WHERE id = $1", [again, id]);
      expect(await activate(a, id)).toMatchObject({ rent: 'paid' });
    });

    it('a paused line comes back with the record of a call that heard the message, and is not charged again', async () => {
      await prices();
      await credit(a, 3 * RENT);
      const id = await heard(a);
      await activate(a, id);
      await pauseVoiceLine({ accountId: a.t.accountId }, id);
      const paidTo = (await line(id)).paid_to;
      await q('DELETE FROM voice_webhook_receipts WHERE line_id = $1', [id]);
      await refused(() => activate(a, id), 'no_unanswered_record');
      const [call] = await q<{ id: string }>('SELECT id::text FROM voice_calls WHERE line_id = $1 AND fallback IS NOT NULL', [id]);
      // Answered, and matched with a call that heard no message: no proof.
      const [{ id: talked }] = await q<{ id: string }>(`INSERT INTO voice_calls(account_id, channel, direction, status, line_id, livekit_call_id, max_call_seconds, ended_at)
        VALUES($1, 'pstn', 'inbound', 'missed', $2, $3, 300, now()) RETURNING id::text`, [a.t.accountId, id, `SCL_${randomUUID()}`]);
      await record(id, { answered_at: ago(31), duration_seconds: 20, outcome: 'matched', call_id: talked });
      await refused(() => activate(a, id), 'no_unanswered_record');
      // Or with one that heard it on another line.
      await q("UPDATE voice_calls SET fallback = 'message', line_id = $2 WHERE id = $1", [talked, a.t.lineId]);
      await refused(() => activate(a, id), 'no_unanswered_record');
      await record(id, { answered_at: ago(31), duration_seconds: 20, outcome: 'matched', call_id: call.id });
      expect(await activate(a, id)).toEqual({ rent: 'none', releaseRequested: false });
      expect(await line(id)).toMatchObject({ status: 'active', paid_to: paidTo });
    });

    it('says when the owner has asked to give the number back', async () => {
      const id = await heard(a);
      await meanwhile(async (db) => {
        await db.query("SELECT set_config('app.account_id', $1, true), set_config('app.account_role', 'owner', true)", [a.t.accountId]);
        await db.query('UPDATE voice_lines SET release_requested_at = now() WHERE id = $1', [id]);
        await db.query('COMMIT');
      });
      expect(await activate(a, id)).toEqual({ rent: 'none', releaseRequested: true });
    });

    it('another workspace cannot take a step on it', async () => {
      const id = await heard(a), ctx = { accountId: b.t.accountId };
      await refused(() => connect(b, id), 'line_not_found');
      await refused(() => activate(b, id), 'line_not_found');
      await refused(() => pauseVoiceLine(ctx, id), 'line_not_found');
      await refused(() => removeVoiceLine(ctx, id), 'line_not_found');
      await refused(() => changeVoiceLineTrunk(ctx, id, newTrunk()), 'line_not_found');
      await refused(() => allowVoiceLineForward(ctx, id, null), 'line_not_found');
    });
  });

  describe('while the workspace is being deleted', () => {
    const closing = () => q("INSERT INTO account_lifecycle(account_id, status, deletion_requested_at, purge_after) VALUES($1, 'closing', now(), now() + interval '30 days')", [a.t.accountId]);

    it('add --request is refused, also for the line it added before', async () => {
      await closing();
      await refused(() => add(a), 'workspace_closing');
      await q('DELETE FROM account_lifecycle WHERE account_id = $1', [a.t.accountId]);
      await add(a);
      await closing();
      await refused(() => add(a), 'workspace_closing');
    });

    it('add --label is refused, with the switch on and off', async () => {
      const ours = newNumber();
      plivo.numbers.set(ours, null);
      await link(a.t, null, null);
      await q('DELETE FROM voice_line_requests WHERE account_id = $1', [a.t.accountId]);
      await closing();
      for (const on of ['true', '']) {
        vi.stubEnv('VOICE_LINES_ENABLED', on);
        await refused(() => createVoiceLine({ accountId: a.t.accountId }, { label: 'x', phoneNumber: ours, sipTrunkId: newTrunk() }, plivo), 'workspace_closing');
      }
    });

    it('connect is refused', async () => {
      const { id } = await add(a);
      await record(id);
      await closing();
      await refused(() => connect(a, id), 'workspace_closing');
    });

    it('activate is refused, and takes no month', async () => {
      await prices();
      await credit(a, 3 * RENT);
      const id = await heard(a);
      await closing();
      await refused(() => activate(a, id), 'workspace_closing');
    });

    it('pause, stop-forward and remove go on', async () => {
      const id = await heard(a), ctx = { accountId: a.t.accountId };
      await activate(a, id);
      await q("UPDATE voice_lines SET forward_number = '919800000001', forward_allowed_number = '919800000001' WHERE id = $1", [id]);
      await closing();
      await pauseVoiceLine(ctx, id);
      await allowVoiceLineForward(ctx, id, null);
      expect(await line(id)).toMatchObject({ status: 'paused' });
      expect(await q('SELECT 1 FROM voice_lines WHERE id = $1 AND forward_allowed_number IS NULL', [id])).toHaveLength(1);
      await removeVoiceLine(ctx, id);
      expect(await q('SELECT 1 FROM voice_lines WHERE id = $1 AND deleted_at IS NOT NULL', [id])).toHaveLength(1);
    });
  });

  describe('its trunk, its staff phone and its end', () => {
    it('a new trunk makes it pending until every test is done again, and keeps what is paid', async () => {
      await prices();
      await credit(a, 3 * RENT);
      const id = await heard(a), ctx = { accountId: a.t.accountId }, next = newTrunk();
      await activate(a, id);
      await refused(() => changeVoiceLineTrunk(ctx, id, next), 'wrong_status');
      await pauseVoiceLine(ctx, id);
      const { paid_to } = await line(id);
      await refused(() => changeVoiceLineTrunk(ctx, id, b.t.trunk), 'already_in_use');
      await refused(() => changeVoiceLineTrunk(ctx, id, 'a b'), 'invalid_trunk');
      // The trunk it has already.
      const before = await everything();
      await changeVoiceLineTrunk(ctx, id, a.trunk);
      expect(await everything()).toEqual(before);
      const [{ id: live }] = await q<{ id: string }>(`INSERT INTO voice_calls(account_id, channel, direction, status, line_id, livekit_call_id, max_call_seconds)
        VALUES($1, 'pstn', 'inbound', 'ringing', $2, $3, 300) RETURNING id::text`, [a.t.accountId, id, `SCL_${randomUUID()}`]);
      await refused(() => changeVoiceLineTrunk(ctx, id, next), 'calls_running');
      await q('DELETE FROM voice_calls WHERE id = $1', [live]);
      await changeVoiceLineTrunk(ctx, id, next);
      a.trunk = next;
      expect(await line(id)).toMatchObject({ status: 'pending', trunk: next, paid_to });
      expect(await audits(a, 'trunk_changed')).toEqual([{ resource_id: id, metadata: { via: 'operator_command' } }]);
      expect(await ring(a)).toEqual({ error: 'line_unknown' });
      await refused(() => connect(a, id), 'tests_before_trunk_change');
      await refused(() => connect(a, id, { directSipRefusedAt: new Date() }), 'tests_before_trunk_change');
      const again = { directSipRefusedAt: new Date(), callRangAt: new Date() };
      // The record of the old trunk proves nothing about the new one, also when its call ended only after the change.
      await refused(() => connect(a, id, again), 'no_unanswered_record');
      await record(id, { initiated_at: ago(1), ended_at: new Date() });
      await refused(() => connect(a, id, again), 'no_unanswered_record');
      await record(id, { initiated_at: new Date(), ended_at: new Date() });
      await connect(a, id, again);
      // Nor does the message that was heard on the old one, a moment ago.
      await refused(() => activate(a, id, again), 'no_fallback_test');
      await refused(() => activate(a, id, { ...again, fallbackHeardAt: ago(1) }), 'tests_before_trunk_change');
      await ring(a);
      await activate(a, id, again);
      expect(await line(id)).toMatchObject({ status: 'active', paid_to });
      expect(await rents(a)).toHaveLength(1);
    });

    it('calls from before a new trunk are confirmed by a late record, and do not stand in the way', async () => {
      const id = await heard(a), ctx = { accountId: a.t.accountId }, seconds = (n: number) => new Date(Date.now() - n * 1000);
      await activate(a, id);
      await q("UPDATE voice_lines SET created_at = now() - interval '1 day' WHERE id = $1", [id]);
      await q('DELETE FROM voice_calls WHERE line_id = $1', [id]);
      const stored = async (row: Record<string, unknown>) => {
        const all: Record<string, unknown> = { account_id: a.t.accountId, channel: 'pstn', direction: 'inbound', line_id: id, livekit_call_id: `SCL_${randomUUID()}`, max_call_seconds: 300, ...row };
        const names = Object.keys(all);
        return (await q<{ id: string }>(`INSERT INTO voice_calls(${names.join(',')}) VALUES(${names.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id::text`, Object.values(all)))[0].id;
      };
      const [talker, listener] = [mobile(), mobile()];
      const talked = await stored({ status: 'completed', remote_phone: talker, started_at: seconds(600), answered_at: seconds(594), ended_at: seconds(534), last_event_at: seconds(534),
        duration_seconds: 60, ended_by: 'caller', end_reason: 'caller_hung_up' });
      const listened = await stored({ status: 'missed', remote_phone: listener, started_at: seconds(60), ended_at: seconds(59), last_event_at: seconds(59), ended_by: 'service',
        end_reason: 'line_paused', fallback: 'message' });
      await pauseVoiceLine(ctx, id);
      a.trunk = newTrunk();
      await changeVoiceLineTrunk(ctx, id, a.trunk);

      const reports = [
        { callUuid: randomUUID(), callerNumber: talker, initiatedAt: seconds(603), answeredAt: seconds(595), endedAt: seconds(535), durationSeconds: 60 },
        { callUuid: randomUUID(), callerNumber: listener, initiatedAt: seconds(62), answeredAt: seconds(55), endedAt: seconds(40), durationSeconds: 15 },
      ].map((report) => ({ direction: 'inbound' as const, lineNumber: a.number, hangupCode: 4000, hangupSource: 'customer', ...report }));
      await persistProviderReceipts('record', reports);
      for (const [i, callId] of [talked, listened].entries()) {
        const [receipt] = await q<{ id: string }>('SELECT id::text FROM voice_webhook_receipts WHERE dedupe_key = $1', [receiptDedupeKey('record', reports[i].callUuid)]);
        await runVoiceStatus({ receiptId: receipt.id, look: 0 });
        expect(await q('SELECT outcome, call_id::text FROM voice_webhook_receipts WHERE id = $1', [receipt.id])).toEqual([{ outcome: 'matched', call_id: callId }]);
        expect(await q('SELECT 1 FROM voice_calls WHERE id = $1 AND provider_confirmed_at IS NOT NULL', [callId])).toHaveLength(1);
      }
      await q("DELETE FROM jobs WHERE type = 'voice.status' AND lane_key = ANY($1::text[])", [reports.map((report) => `voice:${report.callUuid}`)]);
      const again = { directSipRefusedAt: new Date(), callRangAt: new Date() };
      // Both are matched, but they came in on the old trunk.
      await refused(() => connect(a, id, again), 'no_unanswered_record');
      await record(id, { initiated_at: new Date(), ended_at: new Date() });
      await connect(a, id, again);
      expect((await line(id)).status).toBe('paused');
    });

    it('forwards only to the very number staff have tested', async () => {
      const { id } = await add(a), ctx = { accountId: a.t.accountId }, phone = mobile(), other = mobile();
      await record(id);
      await connect(a, id);
      const choose = (number: string) => q("UPDATE voice_lines SET fallback = 'forward', forward_number = $2 WHERE id = $1", [id, number]);
      const allow = (number: string, answeredAt = ago(5)) => allowVoiceLineForward(ctx, id, { number, answeredAt });
      await refused(() => allow(phone), 'forward_number_changed');
      await choose(phone);
      expect((await ring(a)).fallback).toMatchObject({ mode: 'message' });
      await refused(() => allow(other), 'forward_number_changed');
      await refused(() => allow(phone, ago(24 * 60 + 1)), 'invalid_test_times');
      await refused(() => allow(phone, ago(-5)), 'invalid_test_times');
      vi.stubEnv('VOICE_LINES_ENABLED', '');
      await refused(() => allow(phone), 'lines_off');
      vi.stubEnv('VOICE_LINES_ENABLED', 'true');
      await allow(phone);
      await allow(phone);
      const allowed = await audits(a, 'forward_allowed');
      expect(allowed.map((row) => row.resource_id)).toEqual([id]);
      expect(JSON.stringify(allowed)).not.toContain(phone);
      expect((await ring(a)).fallback).toMatchObject({ mode: 'forward', transfer_to: phone });
      // The customer changes it: untested again.
      await choose(other);
      expect((await ring(a)).fallback).toMatchObject({ mode: 'message' });
      await choose(phone);
      await allowVoiceLineForward(ctx, id, null);
      expect((await ring(a)).fallback).toMatchObject({ mode: 'message' });
      expect(await audits(a, 'forward_stopped')).toHaveLength(1);
      // A number of ours, of any workspace.
      const theirs = mobile();
      await choose(theirs);
      await q('UPDATE voice_lines SET phone_number = $2 WHERE id = $1', [b.t.lineId, theirs]);
      await refused(() => allow(theirs), 'forward_to_our_line');
    });

    it('removing it opens one item for staff, which the next answers keep right, and which a later one can follow', async () => {
      const { id } = await add(a), check = (now?: Date) => runVoiceLineCheck(a.t.accountId, () => {}, plivo, now);
      // The shell of the operator may not have the switch: the number is rented all the same.
      vi.stubEnv('VOICE_LINES_ENABLED', '');
      await removeVoiceLine({ accountId: a.t.accountId }, id);
      vi.stubEnv('VOICE_LINES_ENABLED', 'true');
      const [item, ...more] = await items(a);
      expect(more).toEqual([]);
      expect(item).toMatchObject({ source_ref: `${id}:removed:at_once`, status: 'open',
        detail: { reason: 'removed', place: 'not_read', line_id: id, subaccount_id: a.sub, trunk_id: a.trunk, last4: a.number.slice(-4) } });
      expect(JSON.stringify(item)).not.toContain(a.number);
      await check();
      expect((await items(a)).map((row) => row.detail.place)).toEqual(['expected']);
      // Still open after 3 days: no second one. Closed without giving the number back: a new one.
      const later = new Date(Date.now() + 4 * 86_400_000);
      await check(later);
      expect(await items(a)).toHaveLength(1);
      await q("UPDATE billing_reconciliation_items SET status = 'resolved', resolved_at = now(), resolved_by_email = $2, resolution_note = 'x' WHERE account_id = $1", [a.t.accountId, STAFF]);
      await check(later);
      expect((await items(a)).map((row) => row.source_ref)).toEqual([`${id}:removed:at_once`, `${id}:removed`]);
      expect(await q('SELECT 1 FROM voice_lines WHERE id = $1 AND provider_released_at IS NULL', [id])).toHaveLength(1);
    });

    it('opens the item for a line that was asked for also when its link is undone and the switch is off here', async () => {
      const { id } = await add(a);
      await link(a.t, null, null);
      vi.stubEnv('VOICE_LINES_ENABLED', '');
      await removeVoiceLine({ accountId: a.t.accountId }, id);
      expect((await items(a)).map((row) => row.source_ref)).toEqual([`${id}:removed:at_once`]);
    });

    it.each([['a customer', true], ['our own line with the switch off', false]])('removing it ends what the wish to give it back asked for: one open item for one number, %s', async (_what, theirs) => {
      const c = theirs ? a : b, ctx = { accountId: c.t.accountId };
      if (!theirs) { await q('DELETE FROM voice_line_requests WHERE account_id = $1', [b.t.accountId]); await link(b.t, null, null); vi.stubEnv('VOICE_LINES_ENABLED', ''); }
      const { id } = theirs ? await add(a) : await createVoiceLine(ctx, { label: 'Ours', phoneNumber: b.number, sipTrunkId: b.trunk });
      await setVoiceLineRelease({ ...ctx, userId: c.t.users.owner.userId, role: 'owner' }, id, c.number.slice(-4));
      await runVoiceLineCheck(ctx.accountId, () => {}, plivo);
      const open = async () => (await items(c)).filter((item) => item.status === 'open').map((item) => item.detail.reason);
      expect(await open()).toEqual(['release_asked']);
      await removeVoiceLine(ctx, id);
      expect(await open()).toEqual(['removed']);
      await runVoiceLineCheck(ctx.accountId, () => {}, plivo);
      expect(await open()).toEqual(['removed']);
    });

    it('adding the number again tells staff at once not to give it back', async () => {
      const first = await add(a);
      await removeVoiceLine({ accountId: a.t.accountId }, first.id);
      a.requestId = await request(a.t, 'checking', 'approved');
      await add(a);
      const [item, ...more] = await items(a);
      expect([item.source_ref, item.detail.place, more]).toEqual([`${first.id}:removed:at_once`, 'in_use_here', []]);
      expect(item.detail.to_do).toMatch(/^Do NOT give this number back/);
    });

    it('our own line is added, activated and removed without the phone company, and without an item while the switch is off', async () => {
      const ctx = { accountId: b.t.accountId };
      await q('DELETE FROM voice_line_requests WHERE account_id = $1', [b.t.accountId]);
      await link(b.t, null, null);
      vi.stubEnv('VOICE_LINES_ENABLED', 'false');
      vi.stubEnv('VOICE_WALLET_ENABLED', 'false');
      // Nor the calling terms (ca3-d1).
      vi.stubEnv('VOICE_TERMS_VERSION', '');
      await q('DELETE FROM voice_terms_acceptances WHERE account_id = $1', [b.t.accountId]);
      const { id } = await createVoiceLine(ctx, { label: 'Ours', phoneNumber: b.number, sipTrunkId: b.trunk });
      await record(id);
      await refused(() => connect(b, id), 'lines_off');
      expect(await activate(b, id, { fallbackHeardAt: undefined }, null)).toEqual({ rent: null, releaseRequested: false });
      expect(await line(id)).toMatchObject({ status: 'active', paid_to: null });
      await pauseVoiceLine(ctx, id);
      await removeVoiceLine(ctx, id);
      expect(await items(b)).toEqual([]);
      expect(plivo.asked).toEqual([]);
    });
  });

  describe('a line that was added as our own, activated with the switch on (ca3-d1)', () => {
    /** Nobody has asked for a number or linked anything; our main account has one. Ready for activation but for whose line it is. */
    async function own(c: Customer, number = newNumber()) {
      await q('DELETE FROM voice_line_requests WHERE account_id = $1', [c.t.accountId]);
      await link(c.t, null, null);
      await q('DELETE FROM voice_terms_acceptances WHERE account_id = $1', [c.t.accountId]);
      if (!plivo.numbers.has(number)) plivo.numbers.set(number, null);
      const { id } = await createVoiceLine({ accountId: c.t.accountId }, { label: 'Ours', phoneNumber: number, sipTrunkId: newTrunk() }, plivo);
      await record(id);
      return { id, number };
    }
    const activateOwn = (c: Customer, id: string, provider: NumberProvider | null = plivo) => activate(c, id, { fallbackHeardAt: undefined }, provider);

    it('ours goes live, and again after a pause, without terms or a month', async () => {
      await prices();
      const { id } = await own(a);
      for (let run = 0; run < 2; run += 1) {
        expect(await activateOwn(a, id)).toEqual({ rent: null, releaseRequested: false });
        await pauseVoiceLine({ accountId: a.t.accountId }, id);
      }
      // A request that was refused or taken back makes nobody a customer.
      await q('UPDATE voice_line_requests SET cancelled_at = now() WHERE id = $1', [await request(a.t)]);
      await activateOwn(a, id);
      expect(await line(id)).toMatchObject({ status: 'active', paid_to: null });
      expect(await rents(a)).toEqual([]);
    });

    it('is refused when the workspace has become a customer since, by its request or its link, also when it was paused', async () => {
      const { id, number } = await own(a);
      await activateOwn(a, id);
      await pauseVoiceLine({ accountId: a.t.accountId }, id);
      a.requestId = await request(a.t);
      await expect(activateOwn(a, id)).rejects.toMatchObject({ code: 'request_needed', openRequest: a.requestId });
      await refused(() => activateOwn(a, id), 'request_needed');
      for (const step of ['checking', 'approved']) await q('UPDATE voice_line_requests SET status = $2 WHERE id = $1', [a.requestId, step]);
      await link(a.t, a.sub, a.application);
      await kyc(a.t, 'accepted');
      plivo.numbers.set(number, a.sub);
      await refused(() => activateOwn(a, id), 'request_needed');
      await q('UPDATE voice_line_requests SET cancelled_at = now() WHERE id = $1', [a.requestId]);
      await refused(() => activateOwn(a, id), 'request_needed');
      // Also where the switch is off: the line would answer without terms once it is on.
      vi.stubEnv('VOICE_LINES_ENABLED', 'false');
      await refused(() => activateOwn(a, id, null), 'request_needed');
      vi.stubEnv('VOICE_LINES_ENABLED', 'true');
      // The way out: the same number, asked for.
      await removeVoiceLine({ accountId: a.t.accountId }, id);
      a.requestId = await request(a.t, 'checking', 'approved');
      expect((await add(a, { phoneNumber: number })).status).toBe('pending');
    });

    it('is refused when it was added with the switch off and its number is not in our main account', async () => {
      vi.stubEnv('VOICE_LINES_ENABLED', 'false');
      // Rented for this workspace, which is not linked and has taken its request back.
      const { id } = await own(a, a.number);
      await q('UPDATE voice_line_requests SET cancelled_at = now() WHERE id = $1', [await request(a.t)]);
      vi.stubEnv('VOICE_LINES_ENABLED', 'true');
      await refused(() => activateOwn(a, id), 'number_not_in_main_account');
      plivo.numbers.delete(a.number);
      await refused(() => activateOwn(a, id), 'number_not_in_main_account');
      plivo.numbers.set(a.number, { error: 'unavailable' });
      await refused(() => activateOwn(a, id), 'provider_not_checked');
      await refused(() => activateOwn(a, id, null), 'provider_not_checked');
      // With the switch off the phone company is not asked, as before.
      vi.stubEnv('VOICE_LINES_ENABLED', 'false');
      expect(await activateOwn(a, id, null)).toEqual({ rent: null, releaseRequested: false });
    });
  });

  describe('at the same time', () => {
    const noDeadlock = (results: PromiseSettledResult<unknown>[]) =>
      expect(JSON.stringify(results.map((r) => (r.status === 'rejected' ? `${r.reason} ${JSON.stringify(r.reason)}` : '')))).not.toMatch(/deadlock|40P01/);

    it('the line check, the rent, staff and the steps: no deadlock, one month, one line', async () => {
      await prices();
      await credit(a, 10 * RENT);
      plivo.applications.set(`${a.sub}/${a.application}`, 'accepted');
      const id = await heard(a), run = () => runVoiceLineCheck(a.t.accountId, () => {}, plivo);
      for (let round = 0; round < 3; round += 1) {
        noDeadlock(await Promise.allSettled([run(), activate(a, id), runVoiceRent(a.t.accountId), link(a.t, a.sub, a.application), add(a), run(), activate(a, id),
          pauseVoiceLine({ accountId: a.t.accountId }, id), ring(a)]));
      }
      expect(await rents(a)).toHaveLength(1);
      expect(await q('SELECT 1 FROM voice_lines WHERE phone_number = $1', [a.number])).toHaveLength(1);
    });

    it('every step waits for the workspace first, holding neither its line nor its link', async () => {
      const id = await heard(a);
      const results = await meanwhile(async (db) => {
        await db.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [a.t.accountId]);
        const all = Promise.allSettled([activate(a, id), add(a)]);
        await lockWaits(2);
        await db.query('SELECT 1 FROM voice_lines WHERE account_id = $1 FOR UPDATE NOWAIT', [a.t.accountId]);
        await db.query('SELECT 1 FROM voice_provider_accounts WHERE account_id = $1 FOR UPDATE NOWAIT', [a.t.accountId]);
        await db.query('COMMIT');
        return all;
      });
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    });

    it('a step locks the link before the line, as the line check does', async () => {
      const id = await heard(a);
      const result = await meanwhile(async (db) => {
        await db.query('SELECT 1 FROM voice_provider_accounts WHERE account_id = $1 FOR UPDATE', [a.t.accountId]);
        const activating = activate(a, id);
        await lockWaits(1);
        await db.query('SELECT 1 FROM voice_lines WHERE id = $1 FOR UPDATE NOWAIT', [id]);
        await db.query('COMMIT');
        return activating;
      });
      expect(result).toMatchObject({ rent: 'none' });
    });

    it('a purge: no deadlock, and no line in a workspace that is gone', async () => {
      const id = await heard(b);
      await q(`INSERT INTO account_lifecycle(account_id, status, deletion_requested_at, purge_after)
        SELECT unnest($1::uuid[]), 'closing', now() - interval '31 days', now() - interval '1 day'`, [accounts()]);
      vi.spyOn(console, 'info').mockImplementation(() => {});
      const purge = (c: Customer) => runWorkspacePurge(c.t.accountId, { WORKSPACE_PURGE_ENABLED: 'true' });
      const results = await Promise.allSettled([purge(a), add(a), purge(b), activate(b, id), removeVoiceLine({ accountId: b.t.accountId }, id)]);
      noDeadlock(results);
      expect([results[0], results[2]]).toMatchObject([{ value: { state: 'purged' } }, { value: { state: 'purged' } }]);
      expect(await q('SELECT 1 FROM voice_lines WHERE account_id = ANY($1::uuid[])', [accounts()])).toEqual([]);
      await refused(() => add(a), 'kyc_not_accepted');
    });
  });

  describe('the gate for calls out', () => {
    const gate = (c: Customer, id: string) => withTenant({ accountId: c.t.accountId, role: 'owner' }, (tx) => lineOutboundRefusal(tx, c.t.accountId, id), getWorkerPrisma());
    const declare = (id: string) => q('SELECT crm_platform_voice_declaration_set($1, $2::date, $3, false, $4, $5, true)', [id, istDay(new Date()), 'REF-1', STAFF, REASON]);
    const withdraw = (id: string) => q('SELECT crm_platform_voice_declaration_set($1, NULL, NULL, true, $2, $3, true)', [id, STAFF, REASON]);

    it('refuses while one condition is missing', async () => {
      const id = await heard(a);
      await activate(a, id);
      expect(await gate(a, id)).toBe('declaration_missing');
      await declare(id);
      expect(await gate(a, id)).toBeNull();
      for (const status of ['unknown', 'draft', 'submitted', 'rejected', 'suspended', 'expired']) {
        await kyc(a.t, status);
        expect(await gate(a, id), status).toBe('kyc_missing');
      }
      await kyc(a.t, 'accepted');
      for (const status of ['pending', 'paused']) {
        await q('UPDATE voice_lines SET status = $2 WHERE id = $1', [id, status]);
        expect(await gate(a, id), status).toBe('line_not_active');
      }
      await q("UPDATE voice_lines SET status = 'active', deleted_at = now() WHERE id = $1", [id]);
      expect(await gate(a, id)).toBe('line_not_active');
      await q('UPDATE voice_lines SET deleted_at = NULL WHERE id = $1', [id]);
      vi.stubEnv('VOICE_LINES_ENABLED', '');
      expect(await gate(a, id)).toBe('lines_off');
      vi.stubEnv('VOICE_LINES_ENABLED', 'true');
      expect(await gate(a, id)).toBeNull();
      await withdraw(id);
      expect(await gate(a, id)).toBe('declaration_missing');
      // New ids are unproven, whatever the old ones were.
      await declare(id);
      await link(a.t, a.sub, newId('CA'));
      expect(await gate(a, id)).toBe('kyc_missing');
    });

    it('takes no approval, declaration or line of another workspace, nor of another line, and is no yes for a role that may not see them', async () => {
      const id = await heard(a);
      await activate(a, id);
      await declare(id);
      expect(await gate(b, id)).toBe('line_not_active');
      expect(await gate(a, randomUUID())).toBe('line_not_active');
      expect(await gate(a, a.t.lineId)).toBe('declaration_missing');
      await declare(b.t.lineId);
      await kyc(b.t, 'submitted');
      expect(await gate(b, b.t.lineId)).toBe('kyc_missing');
      const member = { accountId: a.t.accountId, userId: a.t.users.agent.userId, role: 'agent' as const };
      expect(await withTenant(member, (tx) => lineOutboundRefusal(tx, a.t.accountId, id), getPrisma())).toBe('kyc_missing');
    });
  });
});
