// ca1-d: Plivo's reports of ended calls on PostgreSQL, through the real worker role and row security: storing a report
// once, the voice.status job (line, match, apply, looks), tenancy between two workspaces, the lock order against a
// delete, and voiceProvenSql against confirmation.ts. Nothing here contacts Plivo: reports are made up.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { issueInboundToken } from '@/lib/voice/call-tokens';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { voiceConfirmation, voiceProvenSql, type ConfirmableCall, type VoiceConfirmation } from './confirmation';
import { deleteVoiceCall } from './delete-call';
import { advanceDeepTo, advanceReadTo, providerCheckState, recordProviderCheck, voiceCheckedTo } from './provider-check';
import { persistProviderReceipts, receiptDedupeKey, type ProviderEndedCall, type ReceiptSource } from './provider-receipts';
import { runVoiceStatus } from './provider-status';

type Row = Record<string, unknown>;
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await fixtureOwnerPool().query(sql, args)).rows as T[];
const seed = randomBytes(4).toString('hex');
const digits = (n: number) => Array.from({ length: n }, () => randomInt(10)).join('');
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);
const DENIED = '42501';
/** The SQLSTATE of a refused statement, however the driver wraps it. */
const failure = (promise: Promise<unknown>) => promise.then(() => 'ok', (error: unknown) => {
  const e = error as { code?: string; meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } } };
  return e.meta?.driverAdapterError?.cause?.originalCode ?? e.meta?.code ?? e.code ?? String(error);
});

describe.skipIf(!fixtureDatabaseUrls())('Plivo reports of AI calls on PostgreSQL (ca1-d)', { timeout: 180_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  let savedCheck: Row | undefined;
  const accounts = () => [a.accountId, b.accountId];

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'voicestatus' }));
    [savedCheck] = await q("SELECT * FROM voice_provider_checks WHERE provider='plivo'");
  }, 60_000);
  afterEach(async () => {
    vi.unstubAllEnvs();
    await q('DELETE FROM voice_calls WHERE account_id=ANY($1::uuid[])', [accounts()]);
    await q('DELETE FROM voice_lines WHERE account_id=ANY($1::uuid[])', [accounts()]);
    await q('DELETE FROM voice_webhook_receipts WHERE call_uuid LIKE $1', [`t${seed}-%`]);
    await q("DELETE FROM jobs WHERE type='voice.status' AND lane_key LIKE $1", [`voice:t${seed}-%`]);
  });
  afterAll(async () => {
    await q("DELETE FROM voice_provider_checks WHERE provider='plivo'");
    if (savedCheck) await q('INSERT INTO voice_provider_checks(provider,read_to,last_ok_at,last_error,last_error_at,deep_at,deep_to) VALUES($1,$2,$3,$4,$5,$6,$7)',
      ['plivo', savedCheck.read_to, savedCheck.last_ok_at, savedCheck.last_error, savedCheck.last_error_at, savedCheck.deep_at, savedCheck.deep_to]);
    if (a) await cleanupTenants(accounts());
    await closeFixture();
    await disconnectDatabases();
  });

  // ------------------------------------------------------------------------------------------------------------ helpers

  const insert = async (table: string, row: Row) => {
    const names = Object.keys(row);
    return (await q<{ id: string }>(`INSERT INTO ${table}(${names.join(',')}) VALUES(${names.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id::text AS id`, Object.values(row)))[0].id;
  };
  /** A line that has existed for a day: a report from before a line was made belongs to nobody. */
  const line = async (t: TenantFixture, over: Row = {}) => {
    const number = (over.phone_number as string | undefined) ?? `9182${digits(8)}`;
    const id = await insert('voice_lines', { account_id: t.accountId, label: 'Front desk', phone_number: number, sip_trunk_id: `ST_${randomBytes(6).toString('hex')}`, status: 'active', created_at: ago(86_400), ...over });
    return { id, number };
  };
  /** Ours: a phone call that started 1797 s ago, was answered after 6 s and ended by the caller after 60 s more. */
  const call = (t: TenantFixture, lineId: string | null, over: Row = {}) => insert('voice_calls', {
    account_id: t.accountId, channel: 'pstn', direction: 'inbound', purpose: 'inbound', status: 'completed', line_id: lineId, livekit_call_id: `SCL_${randomBytes(6).toString('hex')}`,
    max_call_seconds: 300, started_at: ago(1797), answered_at: ago(1791), ended_at: ago(1731), last_event_at: ago(1731), duration_seconds: 60, ended_by: 'caller',
    end_reason: 'caller_hung_up', remote_phone: CALLER, ...over,
  });
  /** A hidden caller who was refused at once. */
  const refused = () => ({ status: 'missed', answered_at: null, ended_at: ago(1796), last_event_at: ago(1796), duration_seconds: null, ended_by: 'service', end_reason: 'line_paused', remote_phone: null });
  const live = { status: 'in_progress', ended_at: null, ended_by: null, end_reason: null, duration_seconds: null };
  const CALLER = `9198${digits(8)}`;
  const plivoId = () => `t${seed}-${randomUUID()}`;
  /** Plivo: a call to `number` that rang 1800 s ago, was answered after 8 s and lasted 60 s. */
  const report = (number: string, over: Partial<ProviderEndedCall> = {}): ProviderEndedCall => ({
    callUuid: plivoId(), direction: 'inbound', lineNumber: number, callerNumber: CALLER, initiatedAt: ago(1800), answeredAt: ago(1792), endedAt: ago(1732),
    durationSeconds: 60, hangupCode: 4000, hangupSource: 'customer', ...over,
  });
  const unanswered = (number: string, over: Partial<ProviderEndedCall> = {}) => report(number, { answeredAt: null, durationSeconds: 0, endedAt: ago(1780), ...over });
  /** Stores the report and returns its receipt id. */
  const store = async (r: ProviderEndedCall, source: ReceiptSource = 'record') => {
    await persistProviderReceipts(source, [r]);
    return (await q<{ id: string }>('SELECT id::text AS id FROM voice_webhook_receipts WHERE dedupe_key=$1', [receiptDedupeKey(source, r.callUuid)]))[0].id;
  };
  const receipt = async (id: string) => (await q('SELECT * FROM voice_webhook_receipts WHERE id=$1', [id]))[0];
  const row = async (id: string) => (await q('SELECT * FROM voice_calls WHERE id=$1', [id]))[0];
  const events = (id: string) => q("SELECT event_key, kind, source, code, applied FROM voice_call_events WHERE call_id=$1 AND source='provider'", [id]);
  const looks = (receiptId: string) => q<Job>("SELECT * FROM jobs WHERE type='voice.status' AND payload->>'receiptId'=$1 ORDER BY (payload->>'look')::int", [receiptId]);
  /** Runs every look queued for the receipt, whenever it is due. Returns how many ran. */
  const runLooks = async (receiptId: string) => {
    let ran = 0;
    for (let look = 0; look <= 4; look += 1) {
      const job = (await looks(receiptId)).find((j) => j.payload.look === look);
      if (!job) break;
      await runVoiceStatus(job.payload);
      ran += 1;
    }
    return ran;
  };
  const look = (receiptId: string, n = 0) => runVoiceStatus({ receiptId, look: n });
  const token = (t: TenantFixture, callId: string) => withTenant({ accountId: t.accountId, role: 'owner' }, (tx) => issueInboundToken(tx,
    { callId, agentId: null, instanceId: randomBytes(16).toString('base64url'), attempt: 1, maxCallSeconds: 300 }), getWorkerPrisma());
  const tokens = (callId: string) => q('SELECT slot_until, finished_at, revoked_at FROM voice_call_tokens WHERE call_id=$1', [callId]);

  // -------------------------------------------------------------------------------------------------------------- store

  describe('storing a report', () => {
    it('stores one receipt and one job per source and call, whatever is sent again', async () => {
      const { number } = await line(a), r = report(number);
      expect(await persistProviderReceipts('record', [r])).toBe(1);
      expect(await persistProviderReceipts('record', [r, r])).toBe(0);
      expect(await persistProviderReceipts('webhook', [r])).toBe(1);
      expect(await persistProviderReceipts('webhook', [{ ...r, callerNumber: '919000000000', endedAt: ago(5) }])).toBe(0);
      const stored = await q('SELECT source, outcome, looks, caller_number, line_id, call_id, processed_at FROM voice_webhook_receipts WHERE call_uuid=$1 ORDER BY source', [r.callUuid]);
      expect(stored).toEqual(['record', 'webhook'].map((source) => ({ source, outcome: 'waiting', looks: 0, caller_number: CALLER, line_id: null, call_id: null, processed_at: null })));
      const jobs = await q("SELECT tenant_id, payload, lane_key, max_attempts, status FROM jobs WHERE type='voice.status' AND lane_key=$1", [`voice:${r.callUuid}`]);
      expect(jobs).toHaveLength(2);
      for (const job of jobs) expect(job).toMatchObject({ tenant_id: null, lane_key: `voice:${r.callUuid}`, max_attempts: 8, status: 'pending', payload: { look: 0 } });
    });

    it('stores neither receipt nor job when anything in the transaction fails', async () => {
      const { number } = await line(a), good = report(number), bad = { ...report(number), callUuid: `t${seed}-not a call id` };
      await expect(persistProviderReceipts('webhook', [good, bad])).rejects.toThrow();
      expect(await q('SELECT 1 FROM voice_webhook_receipts WHERE call_uuid=$1', [good.callUuid])).toEqual([]);
      expect(await q("SELECT 1 FROM jobs WHERE type='voice.status' AND lane_key=$1", [`voice:${good.callUuid}`])).toEqual([]);
    });

    it('keeps the app role out of both tables, and a worker without a workspace away from every call', async () => {
      const { id } = await line(a);
      await call(a, id);
      for (const table of ['voice_webhook_receipts', 'voice_provider_checks'])
        expect(await failure(withTenant(a.context, (tx) => tx.$queryRawUnsafe(`SELECT 1 FROM ${table}`), getPrisma()))).toBe(DENIED);
      expect(await getWorkerPrisma().$queryRaw`SELECT id FROM voice_calls`).toEqual([]);
      expect(await withTenant({ accountId: b.accountId, role: 'owner' }, (tx) => tx.$queryRaw`SELECT id FROM voice_calls`, getWorkerPrisma())).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------------------------------------------- match

  describe('the voice.status job', () => {
    it('ten reports give ten confirmed calls, and every report twice changes nothing', async () => {
      const { id, number } = await line(a);
      const pairs: { callId: string; r: ProviderEndedCall }[] = [];
      for (let n = 0; n < 10; n += 1) {
        const start = 1800 + n * 300, caller = `9197${digits(8)}`;
        const callId = await call(a, id, { started_at: ago(start - 3), answered_at: ago(start - 9), ended_at: ago(start - 69), last_event_at: ago(start - 69), remote_phone: caller });
        pairs.push({ callId, r: report(number, { callerNumber: caller, initiatedAt: ago(start), answeredAt: ago(start - 8), endedAt: ago(start - 68) }) });
      }
      const ids = [];
      for (const { r } of pairs) ids.push(await store(r));
      for (const receiptId of ids) expect(await runLooks(receiptId)).toBe(1);
      const before = [];
      for (const [n, { callId }] of pairs.entries()) {
        const c = await row(callId);
        expect(c).toMatchObject({ status: 'completed', ended_by: 'caller', duration_seconds: 60, provider_duration_seconds: 60, provider_call_id: null });
        expect(c.provider_confirmed_at).toBeInstanceOf(Date);
        expect(await receipt(ids[n])).toMatchObject({ outcome: 'matched', call_id: callId, line_id: id, caller_number: null, row_expected: true });
        before.push(JSON.stringify([c, await events(callId)]));
      }
      // Every report again, from both sources, and every job again.
      for (const { r } of pairs) { await persistProviderReceipts('record', [r]); await look(await store(r, 'webhook')); }
      for (const receiptId of ids) { await look(receiptId); await look(receiptId, 1); }
      for (const [n, { callId }] of pairs.entries()) expect(JSON.stringify([await row(callId), await events(callId)])).toBe(before[n]);
      expect(await q("SELECT 1 FROM voice_calls WHERE account_id=$1 AND provider_confirmed_at IS NOT NULL", [a.accountId])).toHaveLength(10);
      expect(await q('SELECT 1 FROM voice_calls WHERE account_id=$1', [a.accountId])).toHaveLength(10);
    });

    it('runs through the job handler without a workspace on the job', async () => {
      const { id, number } = await line(a), callId = await call(a, id), receiptId = await store(report(number));
      const [job] = await looks(receiptId);
      expect(job.tenant_id).toBeNull();
      await handleJob(job);
      expect(await receipt(receiptId)).toMatchObject({ outcome: 'matched', call_id: callId });
    });

    it.each([['webhook', 'record'], ['record', 'webhook']] as const)('%s then %s: the same row, one event, one confirmation', async (first, second) => {
      const { id, number } = await line(a), callId = await call(a, id), r = report(number);
      await look(await store(r, first));
      const after = JSON.stringify([await row(callId), await events(callId)]);
      const later = await store(r, second);
      await look(later);
      expect(JSON.stringify([await row(callId), await events(callId)])).toBe(after);
      expect(await events(callId)).toEqual([{ event_key: `plivo:${r.callUuid}:ended`, kind: 'ended', source: 'provider', code: 'plivo_4000', applied: false }]);
      expect(await receipt(later)).toMatchObject({ outcome: 'matched', call_id: callId, caller_number: null });
    });

    it('matches by Plivo\'s id, also when number and time say nothing', async () => {
      const { id, number } = await line(a), r = report(number, { callerNumber: null });
      const callId = await call(a, id, { provider_call_id: r.callUuid, remote_phone: '919000000001', started_at: ago(1700), answered_at: ago(1690), ended_at: ago(1600), last_event_at: ago(1600) });
      const receiptId = await store(r);
      await look(receiptId);
      expect(await receipt(receiptId)).toMatchObject({ outcome: 'matched', call_id: callId });
    });

    it('matches a call whose contact is linked, so remote_phone is empty, in another spelling of the number', async () => {
      const { id, number } = await line(a), phone = `9189${digits(8)}`;
      const [contact] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Caller') RETURNING id::text AS id", [a.accountId, a.users.owner.userId, `+${phone}`]);
      const callId = await call(a, id, { contact_id: contact.id, remote_phone: null });
      const receiptId = await store(report(number, { callerNumber: `910${phone.slice(2)}` }));
      await look(receiptId);
      expect(await receipt(receiptId)).toMatchObject({ outcome: 'matched', call_id: callId });
      await q('DELETE FROM voice_calls WHERE id=$1', [callId]);
      await q('DELETE FROM contacts WHERE id=$1', [contact.id]);
    });

    it('a hidden number matches only a call whose end was proven; two candidates are ambiguous', async () => {
      const { id, number } = await line(a);
      const swept = await call(a, id, { remote_phone: null, status: 'unknown', ended_at: ago(900), last_event_at: ago(900), ended_by: 'sweep', end_reason: 'no_word', duration_seconds: null });
      const hidden = await store(report(number, { callerNumber: null }));
      expect(await runLooks(hidden)).toBe(5);
      expect(await receipt(hidden)).toMatchObject({ outcome: 'unseen', call_id: null });
      expect((await row(swept)).provider_confirmed_at).toBeNull();

      const one = await call(a, id), two = await call(a, id);
      const both = await store(report(number));
      await look(both);
      expect(await receipt(both)).toMatchObject({ outcome: 'ambiguous', call_id: null, caller_number: null });
      for (const c of [one, two]) expect((await row(c)).provider_confirmed_at).toBeNull();
    });

    it('two calls at the same time from one number: never one call confirmed twice', async () => {
      // One row of ours (the other call never reached the app), two records of Plivo that both fit it.
      const { id, number } = await line(a);
      const callId = await call(a, id, { status: 'unknown', ended_at: ago(900), last_event_at: ago(900), ended_by: 'sweep', end_reason: 'no_word', duration_seconds: null });
      const one = await store(report(number)), two = await store(report(number, { endedAt: ago(1700), durationSeconds: 92 }));
      for (let n = 0; n <= 4; n += 1) { await look(one, n); await look(two, n); }
      expect([(await receipt(one)).outcome, (await receipt(two)).outcome]).toEqual(['ambiguous', 'ambiguous']);
      expect(await row(callId)).toMatchObject({ status: 'unknown', provider_confirmed_at: null, provider_duration_seconds: null });
      expect(await events(callId)).toEqual([]);
      // And with Plivo's id on the call: the second Plivo call that fits it by number and time is refused.
      const r = report(number), known = await call(a, id, { provider_call_id: r.callUuid, started_at: ago(5000), answered_at: ago(4990), ended_at: ago(4900), last_event_at: ago(4900) });
      await look(await store({ ...r, initiatedAt: ago(5003), answeredAt: ago(4991), endedAt: ago(4901) }));
      const confirmedAt = (await row(known)).provider_confirmed_at;
      const rival = await store(report(number, { initiatedAt: ago(5003), answeredAt: ago(4991), endedAt: ago(4901) }));
      expect(await runLooks(rival)).toBe(5);
      expect((await receipt(rival)).outcome).toBe('unseen');
      expect((await row(known)).provider_confirmed_at).toEqual(confirmedAt);
      expect(await events(known)).toHaveLength(1);
    });

    it('ca3-c: a call that came in is confirmed also when we phoned the same person from that line at that moment', async () => {
      const { id, number } = await line(a);
      for (const ours of [{ status: 'failed', ended_by: 'service', end_reason: 'busy' }, { status: 'unknown', ended_by: 'sweep', end_reason: 'no_word' }]) {
        const out = await call(a, id, { direction: 'outbound', purpose: 'service', answered_at: null, duration_seconds: null, ...ours }), cameIn = await call(a, id);
        const receiptId = await store(report(number));
        await runLooks(receiptId);
        expect(await receipt(receiptId)).toMatchObject({ outcome: 'matched', call_id: cameIn });
        expect((await row(cameIn)).provider_confirmed_at).not.toBeNull();
        expect(await row(out)).toMatchObject({ status: ours.status, provider_confirmed_at: null, provider_duration_seconds: null });
        await q('DELETE FROM voice_calls WHERE id=$1', [cameIn]);
        // Without a call of ours that came in, the report is a call we missed, not our own dial.
        const lost = await store(report(number));
        await runLooks(lost);
        expect(await receipt(lost)).toMatchObject({ outcome: 'unseen', call_id: null });
        await q('DELETE FROM voice_calls WHERE id=$1', [out]);
        await q('DELETE FROM voice_webhook_receipts WHERE call_uuid LIKE $1', [`t${seed}-%`]);
      }
    });

    it('shows a disagreement and a duration gap, and changes no final state', async () => {
      const { id, number } = await line(a);
      const refused = await call(a, id, { status: 'missed', answered_at: null, ended_at: ago(1796), last_event_at: ago(1796), duration_seconds: null, ended_by: 'service', end_reason: 'line_paused' });
      const disagrees = await store(report(number));
      await look(disagrees);
      expect(await receipt(disagrees)).toMatchObject({ outcome: 'disagrees', call_id: refused });
      expect(await row(refused)).toMatchObject({ status: 'missed', end_reason: 'line_paused', answered_at: null, provider_duration_seconds: 60 });
      expect((await row(refused)).provider_confirmed_at).toBeInstanceOf(Date);

      const long = await call(a, id, { started_at: ago(5000), answered_at: ago(4990), ended_at: ago(4930), last_event_at: ago(4930) });
      const gap = await store(report(number, { initiatedAt: ago(5003), answeredAt: ago(4991), endedAt: ago(4925), durationSeconds: 66 }));
      await look(gap);
      expect(await receipt(gap)).toMatchObject({ outcome: 'duration_gap', call_id: long });
      expect(await row(long)).toMatchObject({ duration_seconds: 60, provider_duration_seconds: 66, ended_by: 'caller' });
    });

    it.each([['a known number', CALLER], ['a hidden number', null]])('ca3-b: a refused caller with %s who heard the message or was forwarded is matched, stays missed, and does not count as answered elsewhere', async (_name, caller) => {
      const { id, number } = await line(a);
      for (const [fallback, start, seconds] of [['message', 1797, 40], ['forward', 5000, 198]] as const) {
        const refused = await call(a, id, { status: 'missed', started_at: ago(start), answered_at: null, ended_at: ago(start - 1), last_event_at: ago(start - 1), duration_seconds: null,
          ended_by: 'service', end_reason: 'line_paused', remote_phone: caller, fallback });
        const receiptId = await store(report(number, { callerNumber: caller, initiatedAt: ago(start + 3), answeredAt: ago(start - 2), endedAt: ago(start - 2 - seconds), durationSeconds: seconds }));
        await look(receiptId);
        expect(await receipt(receiptId)).toMatchObject({ outcome: 'matched', call_id: refused });
        expect(await row(refused)).toMatchObject({ status: 'missed', answered_at: null, duration_seconds: null, fallback });
      }
    });

    it.each([['a known number', CALLER, 'disagrees'], ['a hidden number', null, 'unseen']])('ca3-b: a "message" of more than 60 s to %s was answered elsewhere', async (_name, caller, outcome) => {
      const { id, number } = await line(a);
      await call(a, id, { ...refused(), remote_phone: caller, fallback: 'message' });
      const receiptId = await store(report(number, { callerNumber: caller, durationSeconds: 61, endedAt: ago(1731) }));
      await runLooks(receiptId);
      expect((await receipt(receiptId)).outcome).toBe(outcome);
    });

    describe('ca3-b: two hidden callers at once, one answered by the agent and one refused with a fallback', () => {
      /** The answered call lasted 60 s. The refused one came 5 s later; its message or forward ended near the end of the other call. */
      const both = async (fallback: string, seconds: number) => {
        const { id, number } = await line(a);
        const answered = await call(a, id, { remote_phone: null }), missed = await call(a, id, { ...refused(), started_at: ago(1792), ended_at: ago(1792), last_event_at: ago(1792), fallback });
        const own = report(number, { callerNumber: null });
        const other = report(number, { callerNumber: null, initiatedAt: ago(1794), answeredAt: ago(1735 + seconds), endedAt: ago(1735), durationSeconds: seconds });
        return { answered, missed, own, other };
      };
      const outcomes = async (own: string, other: string) => [await receipt(own), await receipt(other)].map((r) => [r.outcome, r.call_id]);

      it.each(['message', 'forward'].flatMap((fallback) => ['answered', 'refused'].map((first) => [fallback, first] as const)))('%s, the report of the %s call first: each report finds its own call', async (fallback, first) => {
        const { answered, missed, own, other } = await both(fallback, 45);
        const [one, two] = first === 'answered' ? [own, other] : [other, own];
        // The second report arrives only after the first look at the first.
        const early = await store(one);
        await look(early);
        const late = await store(two);
        await look(late);
        for (const id of [early, late]) for (let n = 1; n <= 2; n += 1) await look(id, n);
        expect(await outcomes(first === 'answered' ? early : late, first === 'answered' ? late : early)).toEqual([['matched', answered], ['matched', missed]]);
        expect(await row(answered)).toMatchObject({ provider_duration_seconds: 60, provider_confirmed_at: expect.any(Date) });
        expect(await row(missed)).toMatchObject({ status: 'missed', provider_duration_seconds: 45 });
      });
      it('both reports there before the first look, in either order: the same', async () => {
        for (const turn of [[0, 1], [1, 0]]) {
          const { answered, missed, own, other } = await both('message', 45);
          const ids = [await store(own), await store(other)];
          for (let n = 0; n <= 2; n += 1) for (const i of turn) await look(ids[i], n);
          expect(await outcomes(ids[0], ids[1])).toEqual([['matched', answered], ['matched', missed]]);
        }
      });
      it('the answered call\'s own report never comes: the other one does not confirm it', async () => {
        const { answered, other } = await both('forward', 45);
        const id = await store(other);
        await runLooks(id);
        expect((await receipt(id)).outcome).toBe('ambiguous');
        expect(await row(answered)).toMatchObject({ provider_confirmed_at: null, provider_duration_seconds: null });
      });
      it('two answered calls, or one that only the sweep ended, stay ambiguous beside a refused one', async () => {
        const { id, number } = await line(a);
        for (const over of [{}, { started_at: ago(1797) }]) await call(a, id, { remote_phone: null, ...over });
        await call(a, id, { ...refused(), fallback: 'message' });
        const r = await store(report(number, { callerNumber: null }));
        await look(r);
        expect((await receipt(r)).outcome).toBe('ambiguous');
        const second = await line(a);
        await call(a, second.id, { status: 'unknown', ended_at: ago(900), last_event_at: ago(900), ended_by: 'sweep', end_reason: 'no_word', duration_seconds: null });
        await call(a, second.id, { ...refused(), remote_phone: CALLER, fallback: 'message' });
        const s = await store(report(second.number));
        await look(s);
        expect((await receipt(s)).outcome).toBe('ambiguous');
      });
    });

    it.each(['refused', 'answered'])('ca3-b: two hidden callers refused at once, and a visible caller answered 40 s later, the %s reports first: every report finds its own call', async (first) => {
      const { id, number } = await line(a);
      const at = (start: number) => ({ started_at: ago(start), ended_at: ago(start - 1), last_event_at: ago(start - 1) });
      const one = await call(a, id, { ...refused(), ...at(1840), fallback: 'message' }), two = await call(a, id, { ...refused(), ...at(1837), fallback: 'message' });
      const answered = await call(a, id);
      const hidden = (start: number) => report(number, { callerNumber: null, initiatedAt: ago(start), answeredAt: ago(start - 6), endedAt: ago(start - 26), durationSeconds: 20 });
      // The later one of the two comes first: it must leave the earlier call to the earlier report.
      const reports: [ProviderEndedCall, string][] = [[hidden(1839), two], [hidden(1842), one], [report(number), answered]];
      for (const [r, callId] of first === 'refused' ? reports : [reports[2], reports[0], reports[1]]) {
        const receiptId = await store(r);
        await look(receiptId);
        expect(await receipt(receiptId)).toMatchObject({ outcome: 'matched', call_id: callId });
      }
      expect((await row(answered)).provider_confirmed_at).toBeInstanceOf(Date);
    });

    it('ca3-b: two refused calls of one caller, a message and a forward: the long report goes to the forward; one too long for two messages still counts as answered elsewhere', async () => {
      const { id, number } = await line(a);
      const long = () => report(number, { endedAt: ago(1692), durationSeconds: 100 });
      await call(a, id, { ...refused(), remote_phone: CALLER, fallback: 'message' });
      const forward = await call(a, id, { ...refused(), remote_phone: CALLER, fallback: 'forward' });
      const fits = await store(long());
      await look(fits);
      expect(await receipt(fits)).toMatchObject({ outcome: 'matched', call_id: forward });
      for (const [caller, outcome] of [[CALLER, 'disagrees'], [null, 'unseen']] as const) {
        const other = await line(a);
        for (let i = 0; i < 2; i += 1) await call(a, other.id, { ...refused(), remote_phone: caller, fallback: 'message' });
        const tooLong = await store({ ...long(), lineNumber: other.number, callerNumber: caller });
        await runLooks(tooLong);
        expect((await receipt(tooLong)).outcome).toBe(outcome);
      }
    });

    it.each(['short', 'long'])('ca3-b: two hidden callers refused at once, a forward of 96 s and a message of 20 s, the %s report first: every report finds its own call', async (first) => {
      const { id, number } = await line(a);
      const at = (start: number) => ({ started_at: ago(start), ended_at: ago(start - 1), last_event_at: ago(start - 1) });
      const hidden = (start: number, seconds: number) => report(number, { callerNumber: null, initiatedAt: ago(start), answeredAt: ago(start - 8), endedAt: ago(start - 8 - seconds), durationSeconds: seconds });
      const forward = await call(a, id, { ...refused(), ...at(1795), fallback: 'forward' }), message = await call(a, id, { ...refused(), ...at(1794), fallback: 'message' });
      const reports: [ProviderEndedCall, string][] = [[hidden(1798, 20), message], [hidden(1800, 96), forward]];
      for (const [r, callId] of first === 'short' ? reports : reports.reverse()) {
        const receiptId = await store(r);
        await runLooks(receiptId);
        expect(await receipt(receiptId)).toMatchObject({ outcome: 'matched', call_id: callId });
      }
    });

    it.each(['forward', 'message'])('ca3-b: a forward of 30 s and a second hidden caller 20 s later who hears the message, the report of the %s first: every report finds its own call', async (first) => {
      const { id, number } = await line(a);
      const at = (start: number) => ({ started_at: ago(start), ended_at: ago(start - 1), last_event_at: ago(start - 1) });
      const hidden = (start: number, seconds: number) => report(number, { callerNumber: null, initiatedAt: ago(start), answeredAt: ago(start - 8), endedAt: ago(start - 8 - seconds), durationSeconds: seconds });
      const forward = await call(a, id, { ...refused(), ...at(1795), fallback: 'forward' }), message = await call(a, id, { ...refused(), ...at(1775), fallback: 'message' });
      const reports: [ProviderEndedCall, string][] = [[hidden(1798, 30), forward], [hidden(1778, 20), message]];
      for (const [r, callId] of first === 'forward' ? reports : reports.reverse()) {
        const receiptId = await store(r);
        await runLooks(receiptId);
        expect(await receipt(receiptId)).toMatchObject({ outcome: 'matched', call_id: callId });
      }
    });

    it.each(['forward', 'message'])('ca3-b: a hidden caller who hears 3 s of the message and a second one 9 s later who is forwarded for 30 s, the report of the %s first: every report finds its own call', async (first) => {
      const { id, number } = await line(a);
      const at = (start: number) => ({ started_at: ago(start), ended_at: ago(start - 1), last_event_at: ago(start - 1) });
      const hidden = (start: number, seconds: number) => report(number, { callerNumber: null, initiatedAt: ago(start), answeredAt: ago(start - 8), endedAt: ago(start - 8 - seconds), durationSeconds: seconds });
      const forward = await call(a, id, { ...refused(), ...at(1795), fallback: 'forward' }), message = await call(a, id, { ...refused(), ...at(1804), fallback: 'message' });
      const reports: [ProviderEndedCall, string][] = [[hidden(1798, 30), forward], [hidden(1807, 3), message]];
      for (const [r, callId] of first === 'forward' ? reports : reports.reverse()) {
        const receiptId = await store(r);
        await runLooks(receiptId);
        expect(await receipt(receiptId)).toMatchObject({ outcome: 'matched', call_id: callId });
      }
    });

    it('ca3-b: a hidden caller who hung up before the message proves nothing; two such calls at once take one report each, also when both are looked at together', async () => {
      const { id, number } = await line(a);
      const hidden = { ...refused(), fallback: 'message' };
      await call(a, id, hidden);
      const gone = await store(unanswered(number, { callerNumber: null }));
      await runLooks(gone);
      expect((await receipt(gone)).outcome).toBe('unseen');
      await call(a, id, hidden);
      const both = [await store(report(number, { callerNumber: null })), await store(report(number, { callerNumber: null }))];
      await Promise.all(both.map((r) => look(r)));
      // The one that lost the row looks again.
      for (const r of both) if ((await receipt(r)).outcome === 'waiting') await look(r, 1);
      const ended = await Promise.all(both.map(receipt));
      expect(ended.map((r) => r.outcome)).toEqual(['matched', 'matched']);
      expect(new Set(ended.map((r) => r.call_id)).size).toBe(2);
    });

    it('a refused call whose Plivo end is 20 s later is confirmed', async () => {
      const { id, number } = await line(a);
      const at = ago(1797);
      const refused = await call(a, id, { status: 'missed', started_at: at, answered_at: null, ended_at: at, last_event_at: at, duration_seconds: null, ended_by: 'service', end_reason: 'workspace_busy' });
      const receiptId = await store(unanswered(number, { endedAt: ago(1777) }));
      await look(receiptId);
      expect(await receipt(receiptId)).toMatchObject({ outcome: 'matched', call_id: refused });
      expect(await row(refused)).toMatchObject({ status: 'missed', end_reason: 'workspace_busy' });
    });

    it('settles a swept ringing call and a swept answered call, and ends their tokens without revoking them', async () => {
      const { id, number } = await line(a);
      const ringing = await call(a, id, { status: 'unknown', answered_at: null, ended_at: ago(1700), last_event_at: ago(1700), ended_by: 'sweep', end_reason: 'no_word', duration_seconds: null });
      const answered = await call(a, id, { status: 'unknown', started_at: ago(5000), answered_at: ago(4990), ended_at: ago(4300), last_event_at: ago(4300), ended_by: 'sweep', end_reason: 'no_word', duration_seconds: null });
      await token(a, ringing); await token(a, answered);
      const first = unanswered(number), second = report(number, { initiatedAt: ago(5003), answeredAt: ago(4991), endedAt: ago(4931) });
      await look(await store(first)); await look(await store(second));
      expect(await row(ringing)).toMatchObject({ status: 'missed', ended_by: 'provider', end_reason: 'provider_not_answered', ended_at: first.endedAt });
      expect(await row(answered)).toMatchObject({ status: 'completed', ended_by: 'provider', end_reason: 'provider_ended', ended_at: second.endedAt, duration_seconds: null, provider_duration_seconds: 60 });
      for (const c of [ringing, answered]) {
        expect(await events(c)).toMatchObject([{ applied: true }]);
        const [t] = await tokens(c);
        expect(t).toMatchObject({ slot_until: null, revoked_at: null });
        expect(t.finished_at).toBeInstanceOf(Date);
      }
    });

    it('fails a call Plivo blocked for leaving India', async () => {
      const { id, number } = await line(a);
      const callId = await call(a, id, { status: 'unknown', answered_at: null, ended_at: ago(1700), last_event_at: ago(1700), ended_by: 'sweep', end_reason: 'no_word', duration_seconds: null });
      const receiptId = await store(unanswered(number, { hangupCode: 4590 }));
      await look(receiptId);
      expect(await row(callId)).toMatchObject({ status: 'failed', end_reason: 'media_left_india', ended_by: 'provider' });
      expect(await events(callId)).toMatchObject([{ kind: 'failed', code: 'plivo_4590', applied: true }]);
      expect((await receipt(receiptId)).hangup_code).toBe(4590);
    });
  });

  // --------------------------------------------------------------------------------------------------------- live calls

  describe('a call that is still live', () => {
    it.each([['equal', true], ['different', false]] as const)('ids %s: the first look waits, the finish never comes, a later look completes the call', async (_name, sameId) => {
      const { id, number } = await line(a), r = report(number, { initiatedAt: ago(103), answeredAt: ago(93), endedAt: ago(30) });
      const callId = await call(a, id, { ...live, started_at: ago(100), answered_at: ago(92), last_event_at: ago(35), provider_call_id: sameId ? r.callUuid : null });
      await token(a, callId);
      const receiptId = await store(r);
      await look(receiptId);
      expect(await receipt(receiptId)).toMatchObject({ outcome: 'waiting', looks: 1, caller_number: CALLER });
      expect(await row(callId)).toMatchObject({ status: 'in_progress', ended_at: null });
      // With Plivo's id the call is confirmed at once; without it nothing is said while our service still posts.
      expect((await row(callId)).provider_confirmed_at === null).toBe(!sameId);
      expect((await receipt(receiptId)).call_id).toBe(sameId ? callId : null);
      expect(await events(callId)).toEqual([]);
      expect((await tokens(callId))[0].slot_until).toBeInstanceOf(Date);
      expect((await looks(receiptId)).map((j) => j.payload.look)).toEqual([0, 1]);

      // Two minutes later: Plivo's end is no longer fresh, and the service stopped posting.
      await q("UPDATE voice_webhook_receipts SET ended_at = ended_at - interval '3 minutes', answered_at = answered_at - interval '3 minutes', initiated_at = initiated_at - interval '3 minutes' WHERE id=$1", [receiptId]);
      await q("UPDATE voice_calls SET started_at = started_at - interval '3 minutes', answered_at = answered_at - interval '3 minutes', last_event_at = last_event_at - interval '3 minutes' WHERE id=$1", [callId]);
      await q("UPDATE voice_call_tokens SET slot_until = now() - interval '1 second' WHERE call_id=$1", [callId]);
      await look(receiptId, 1);
      expect(await receipt(receiptId)).toMatchObject({ outcome: 'matched', call_id: callId, caller_number: null });
      expect(await row(callId)).toMatchObject({ status: 'completed', ended_by: 'provider', end_reason: 'provider_ended', provider_duration_seconds: 60 });
      const [t] = await tokens(callId);
      expect(t).toMatchObject({ slot_until: null, revoked_at: null });
      expect(t.finished_at).toBeInstanceOf(Date);
    });

    it('a finish that arrives during the wait keeps its reason, and the call is confirmed', async () => {
      const { id, number } = await line(a), r = report(number, { initiatedAt: ago(103), answeredAt: ago(93), endedAt: ago(30) });
      const callId = await call(a, id, { ...live, started_at: ago(100), answered_at: ago(92), last_event_at: ago(35), provider_call_id: r.callUuid });
      const receiptId = await store(r);
      await look(receiptId);
      await q("UPDATE voice_calls SET status='completed', ended_at=now() - interval '29 seconds', ended_by='agent', end_reason='goodbye', duration_seconds=63 WHERE id=$1", [callId]);
      await look(receiptId, 1);
      expect(await receipt(receiptId)).toMatchObject({ outcome: 'matched', call_id: callId });
      expect(await row(callId)).toMatchObject({ status: 'completed', ended_by: 'agent', end_reason: 'goodbye', duration_seconds: 63 });
      expect(await events(callId)).toMatchObject([{ applied: false }]);
    });

    it('Plivo says unanswered while our call is in progress: disagrees, slot and tokens unchanged', async () => {
      const { id, number } = await line(a), r = unanswered(number, { initiatedAt: ago(403), endedAt: ago(380) });
      const callId = await call(a, id, { ...live, started_at: ago(400), answered_at: ago(392), last_event_at: ago(300), provider_call_id: r.callUuid });
      await token(a, callId);
      const before = await tokens(callId), receiptId = await store(r);
      await look(receiptId);
      expect(await receipt(receiptId)).toMatchObject({ outcome: 'disagrees', call_id: callId });
      expect(await row(callId)).toMatchObject({ status: 'in_progress', ended_at: null });
      expect(await tokens(callId)).toEqual(before);
      expect(await events(callId)).toMatchObject([{ kind: 'not_answered', applied: false }]);
      expect((await row(callId)).provider_confirmed_at).toBeNull();
    });

    it('a conversation invented on top of a real ring is not confirmed, by id or by fit, and no other Plivo call confirms it', async () => {
      const { id, number } = await line(a);
      for (const sameId of [true, false]) {
        const at = sameId ? 9000 : 1800, r = unanswered(number, { initiatedAt: ago(at), endedAt: ago(at - 8) });
        const callId = await call(a, id, { started_at: ago(at - 1), answered_at: ago(at - 6), ended_at: ago(at - 20), last_event_at: ago(at - 20), duration_seconds: 14, provider_call_id: sameId ? r.callUuid : null });
        const receiptId = await store(r);
        await look(receiptId);
        expect(await receipt(receiptId)).toMatchObject({ outcome: 'disagrees', call_id: callId, caller_number: null });
        const other = await store(report(number, { initiatedAt: ago(at), answeredAt: ago(at - 8), endedAt: ago(at - 30), durationSeconds: 22 }));
        await look(other);
        expect(await receipt(other)).toMatchObject({ outcome: 'waiting', call_id: null });
        expect(await row(callId)).toMatchObject({ status: 'completed', provider_confirmed_at: null, provider_duration_seconds: 0 });
      }
    });

    it('redial: the record of the missed first call does not touch the live second call, which later gets its own', async () => {
      const { id, number } = await line(a);
      const second = await call(a, id, { ...live, started_at: ago(175), answered_at: ago(170), last_event_at: ago(100) });
      await token(a, second);
      const first = await store(unanswered(number, { initiatedAt: ago(200), endedAt: ago(180) }));
      expect(await runLooks(first)).toBe(5);
      expect(await receipt(first)).toMatchObject({ outcome: 'unseen', call_id: null });
      expect(await row(second)).toMatchObject({ status: 'in_progress', provider_confirmed_at: null, provider_duration_seconds: null });
      expect(await events(second)).toEqual([]);
      expect((await tokens(second))[0]).toMatchObject({ finished_at: null });

      await q("UPDATE voice_calls SET status='completed', ended_at=now() - interval '100 seconds', ended_by='caller', duration_seconds=70 WHERE id=$1", [second]);
      const own = await store(report(number, { initiatedAt: ago(176), answeredAt: ago(171), endedAt: ago(101), durationSeconds: 70 }));
      await look(own);
      expect(await receipt(own)).toMatchObject({ outcome: 'matched', call_id: second });
    });
  });

  // -------------------------------------------------------------------------------------------------- only one side knows

  describe('a call only Plivo knows', () => {
    it('five looks with five job rows, then unseen: no call row, no number left', async () => {
      const { id, number } = await line(a), receiptId = await store(report(number));
      expect(await runLooks(receiptId)).toBe(5);
      const jobs = await looks(receiptId);
      expect(jobs.map((j) => j.payload.look)).toEqual([0, 1, 2, 3, 4]);
      expect(new Set(jobs.map((j) => j.lane_key)).size).toBe(1);
      expect(await receipt(receiptId)).toMatchObject({ outcome: 'unseen', looks: 4, caller_number: null, call_id: null, line_id: id, row_expected: true });
      expect((await receipt(receiptId)).processed_at).toBeInstanceOf(Date);
      expect(await q('SELECT 1 FROM voice_calls WHERE account_id=ANY($1::uuid[])', [accounts()])).toEqual([]);
    });

    it('the same job run twice adds one next look, and later looks are due later', async () => {
      const { number } = await line(a), receiptId = await store(report(number));
      await look(receiptId); await look(receiptId); await look(receiptId);
      const jobs = await q<{ look: number; wait: number }>("SELECT (payload->>'look')::int AS look, extract(epoch FROM run_at - now())::float8 AS wait FROM jobs WHERE type='voice.status' AND payload->>'receiptId'=$1 ORDER BY 1", [receiptId]);
      expect(jobs.map((j) => j.look)).toEqual([0, 1]);
      expect(jobs[1].wait).toBeGreaterThan(50);
      expect(jobs[1].wait).toBeLessThan(61);
      expect((await receipt(receiptId)).looks).toBe(1);
    });

    it('expects a row only when it should: not for a pending line, voice off, or a caller who left after 5 s; always for an answered call', async () => {
      const active = await line(a), pending = await line(a, { status: 'pending' });
      vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
      vi.stubEnv('AI_ENABLED', 'true');
      const early = await store(unanswered(active.number, { endedAt: ago(1795) })), waited = await store(unanswered(active.number));
      const notActive = await store(report(pending.number));
      await look(early); await look(waited); await look(notActive);
      vi.stubEnv('VOICE_AGENT_ENABLED', 'false');
      const off = await store(unanswered(active.number)), answered = await store(report(active.number));
      await look(off); await look(answered);
      expect((await receipt(early)).row_expected).toBe(false);
      expect((await receipt(waited)).row_expected).toBe(true);
      expect((await receipt(off)).row_expected).toBe(false);
      expect((await receipt(answered)).row_expected).toBe(true);
      expect(await receipt(notActive)).toMatchObject({ outcome: 'not_active', line_id: pending.id, row_expected: null, caller_number: null });
    });

    it('ends an outbound record and a record for a number that is not ours without looking at any call', async () => {
      const { number } = await line(a);
      const out = await store(report(number, { direction: 'outbound', callerNumber: null })), stranger = await store(report(`9183${digits(8)}`));
      await look(out); await look(stranger);
      expect(await receipt(out)).toMatchObject({ outcome: 'outbound', line_id: null });
      expect(await receipt(stranger)).toMatchObject({ outcome: 'no_line', line_id: null, caller_number: null });
      expect(await looks(stranger)).toHaveLength(1);
    });
  });

  // ------------------------------------------------------------------------------------------------------------ tenancy

  describe('two workspaces', () => {
    it('a record for A\'s number never changes B\'s call, even with the same caller, time and Plivo id', async () => {
      const mine = await line(a), theirs = await line(b), r = report(mine.number);
      const callId = await call(b, theirs.id, { provider_call_id: r.callUuid });
      await token(b, callId);
      const before = JSON.stringify([await row(callId), await tokens(callId)]);
      const receiptId = await store(r);
      expect(await runLooks(receiptId)).toBe(5);
      expect(await receipt(receiptId)).toMatchObject({ outcome: 'unseen', line_id: mine.id, call_id: null });
      expect(JSON.stringify([await row(callId), await tokens(callId)])).toBe(before);
      expect(await q('SELECT 1 FROM voice_call_events WHERE call_id=$1', [callId])).toEqual([]);
    });

    it('a receipt that points at another workspace\'s call changes nothing there', async () => {
      const mine = await line(a), theirs = await line(b);
      const callId = await call(b, theirs.id);
      const receiptId = await store(report(mine.number));
      await q('UPDATE voice_webhook_receipts SET call_id=$2 WHERE id=$1', [receiptId, callId]);
      const before = JSON.stringify(await row(callId));
      await look(receiptId);
      expect(JSON.stringify(await row(callId))).toBe(before);
      expect(await q('SELECT 1 FROM voice_call_events WHERE call_id=$1', [callId])).toEqual([]);
    });

    it('a number that moved from A to B: the old record goes to A, a new one to B', async () => {
      const number = `9182${digits(8)}`;
      const old = await line(a, { phone_number: number, created_at: ago(90_000), deleted_at: ago(3600) });
      const now = await line(b, { phone_number: number, created_at: ago(3000) });
      const oldCall = await call(a, old.id, { started_at: ago(7197), answered_at: ago(7191), ended_at: ago(7131), last_event_at: ago(7131) });
      const newCall = await call(b, now.id);
      const oldReport = await store(report(number, { initiatedAt: ago(7200), answeredAt: ago(7192), endedAt: ago(7132) })), newReport = await store(report(number));
      await look(oldReport); await look(newReport);
      expect(await receipt(oldReport)).toMatchObject({ outcome: 'matched', call_id: oldCall, line_id: old.id });
      expect(await receipt(newReport)).toMatchObject({ outcome: 'matched', call_id: newCall, line_id: now.id });
      // And a record from the hour in which nobody held the number is nobody's.
      const between = await store(report(number, { initiatedAt: ago(3300), answeredAt: ago(3292), endedAt: ago(3232) }));
      await look(between);
      expect((await receipt(between)).outcome).toBe('no_line');
    });
  });

  // ---------------------------------------------------------------------------------------------------- deletes and locks

  describe('against a delete', () => {
    it('a call deleted after it was linked: the receipt ends as matched and never looks for another call', async () => {
      const { id, number } = await line(a), r = report(number, { initiatedAt: ago(103), answeredAt: ago(93), endedAt: ago(30) });
      const callId = await call(a, id, { ...live, started_at: ago(100), answered_at: ago(92), last_event_at: ago(35), provider_call_id: r.callUuid });
      const receiptId = await store(r);
      await look(receiptId);
      await q('DELETE FROM voice_calls WHERE id=$1', [callId]);
      const other = await call(a, id, { started_at: ago(100), answered_at: ago(92), ended_at: ago(30), last_event_at: ago(30) });
      await look(receiptId, 1);
      expect(await receipt(receiptId)).toMatchObject({ outcome: 'matched', caller_number: null });
      expect((await row(other)).provider_confirmed_at).toBeNull();
      expect((await looks(receiptId)).map((j) => j.payload.look)).toEqual([0, 1]);
    });

    it('the real voice.status job and the real erasure of the caller at the same time: no deadlock, no number left', async () => {
      for (let round = 0; round < 5; round += 1) {
        const { id, number } = await line(a);
        const [{ id: contactId }] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,(SELECT owner_user_id FROM accounts WHERE id=$1),$2,'Caller') RETURNING id::text", [a.accountId, `+${CALLER}`]);
        const callId = await call(a, id, round % 2 ? {} : { contact_id: contactId, remote_phone: null }), receiptId = await store(report(number));
        await Promise.all([look(receiptId), runContactErasure(a.accountId, { contactId }, randomUUID())]);
        const end = await receipt(receiptId);
        expect(['matched', 'erased']).toContain(end.outcome);
        expect(end.caller_number).toBeNull();
        expect(await q('SELECT 1 FROM voice_calls WHERE id=$1', [callId])).toEqual([]);
        await q('DELETE FROM voice_webhook_receipts WHERE call_uuid=$1', [callId]);
      }
    });

    describe('while somebody else has the contact of the call', () => {
      const contact = async (phone: string) => (await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,(SELECT owner_user_id FROM accounts WHERE id=$1),$2,'Caller') RETURNING id::text", [a.accountId, phone]))[0].id;
      /** A swept call, so the proof and the end are two writes of its row. The job runs into the lock of the contact; then `meanwhile` runs and commits. */
      const during = async (meanwhile: (query: (sql: string, args: unknown[]) => Promise<unknown>, callId: string) => Promise<unknown>) => {
        const { id, number } = await line(a), contactId = await contact(`+${CALLER}`);
        const callId = await call(a, id, { contact_id: contactId, remote_phone: null, status: 'unknown', ended_by: 'sweep', end_reason: 'no_word', duration_seconds: null });
        const receiptId = await store(report(number)), other = await fixtureOwnerPool().connect();
        try {
          await other.query('BEGIN');
          await other.query('SELECT 1 FROM contacts WHERE id=$1 FOR UPDATE', [contactId]);
          const job = look(receiptId).then(() => 'done', (error: Error) => error.message);
          await vi.waitFor(async () => expect(await q("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).not.toEqual([]), { timeout: 10_000, interval: 50 });
          await meanwhile((sql, args) => other.query(sql, args), callId);
          await other.query('COMMIT');
          return { callId, receiptId, result: await job };
        } finally { other.release(); }
      };
      afterEach(async () => { await q("DELETE FROM contacts WHERE account_id=$1 AND name='Caller'", [a.accountId]); });

      it('an erasure can lock the call: the job waits for the contact first, so there is no deadlock', async () => {
        const { callId, receiptId, result } = await during((query, id) => query('SELECT 1 FROM voice_calls WHERE id=$1 FOR UPDATE', [id]));
        expect(result).toBe('done');
        expect(await receipt(receiptId)).toMatchObject({ outcome: 'matched', call_id: callId });
        expect(await row(callId)).toMatchObject({ status: 'completed' });
      });

      it('a merge moves the call to another contact: nothing is written, and the job runs again', async () => {
        const keep = await contact('');
        const { callId, receiptId, result } = await during((query, id) => query('UPDATE voice_calls SET contact_id=$2 WHERE id=$1', [id, keep]));
        expect(result).toBe('voice status contact moved');
        expect(await receipt(receiptId)).toMatchObject({ outcome: 'waiting', looks: 0 });
        expect(await row(callId)).toMatchObject({ status: 'unknown', provider_confirmed_at: null });
      });

      it('a delete takes the contact off the call: the call is still proven', async () => {
        const { callId, receiptId, result } = await during((query, id) => query('DELETE FROM contacts WHERE id=(SELECT contact_id FROM voice_calls WHERE id=$1)', [id]));
        expect(result).toBe('done');
        expect(await receipt(receiptId)).toMatchObject({ outcome: 'matched' });
        expect(await row(callId)).toMatchObject({ status: 'completed', contact_id: null });
      });
    });

    it('a report that comes only after its call was erased or deleted ends as erased, not as a call we missed; the next caller still counts as missed', async () => {
      for (const how of ['erased', 'deleted'] as const) {
        const { id, number } = await line(a);
        const [{ id: contactId }] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,(SELECT owner_user_id FROM accounts WHERE id=$1),$2,'Caller') RETURNING id::text", [a.accountId, `+${CALLER}`]);
        const callId = await call(a, id, { contact_id: contactId, remote_phone: null });
        if (how === 'erased') await runContactErasure(a.accountId, { contactId }, randomUUID());
        else await deleteVoiceCall({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, callId);
        const r = report(number), record = await store(r), webhook = await store(r, 'webhook');
        const missed = await store(report(number, { callerNumber: `9197${digits(8)}`, initiatedAt: ago(1795) }));
        for (const receiptId of [record, webhook, missed]) await runLooks(receiptId);
        expect(await receipt(record)).toMatchObject({ outcome: 'erased', caller_number: null, call_id: callId });
        expect((await receipt(webhook)).outcome).toBe('matched');
        expect((await receipt(missed)).outcome).toBe('unseen');
        // What is kept of the removed call: the line and the time, no number, and nothing that counts as Plivo's record of a test call.
        const kept = await q('SELECT caller_number, line_id, line_number, outcome FROM voice_webhook_receipts WHERE call_uuid=$1', [callId]);
        expect(kept).toEqual([{ caller_number: null, line_id: null, line_number: number, outcome: 'erased' }]);
        await q('DELETE FROM voice_webhook_receipts WHERE call_uuid=$1', [callId]);
        await q('DELETE FROM contacts WHERE id=$1', [contactId]);
      }
    });

    it('does nothing for a receipt that was erased or finished by retention', async () => {
      const { id, number } = await line(a), callId = await call(a, id), receiptId = await store(report(number));
      await q("UPDATE voice_webhook_receipts SET outcome='erased', processed_at=now(), caller_number=NULL WHERE id=$1", [receiptId]);
      await look(receiptId);
      expect((await receipt(receiptId)).outcome).toBe('erased');
      expect((await row(callId)).provider_confirmed_at).toBeNull();
      await q('DELETE FROM voice_webhook_receipts WHERE id=$1', [receiptId]);
      await expect(look(receiptId)).resolves.toBeUndefined();
    });
  });

  // ------------------------------------------------------------------------------------------------------- confirmation

  describe('confirmation', () => {
    it('voiceCheckedTo is read_to minus five minutes, read_to never moves back, and a good run is not an error', async () => {
      await q("DELETE FROM voice_provider_checks WHERE provider='plivo'");
      expect(await voiceCheckedTo()).toBeNull();
      expect(await providerCheckState()).toEqual({ readTo: null, deepAt: null, deepTo: null });
      expect(await voiceCheckedTo()).toBeNull();
      const to = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
      await advanceReadTo(to);
      await advanceReadTo(new Date(to.getTime() - 3_600_000));
      expect(await voiceCheckedTo()).toEqual(new Date(to.getTime() - 300_000));
      await recordProviderCheck({ error: 'sign_in_failed', deep: false });
      await advanceDeepTo(to);
      await recordProviderCheck({ error: null, deep: false });
      // An unfinished look back keeps its place; a finished one clears it.
      expect(await providerCheckState()).toEqual({ readTo: to, deepAt: null, deepTo: to });
      await recordProviderCheck({ error: null, deep: true });
      expect((await providerCheckState()).deepTo).toBeNull();
      const [check] = await q<{ read_to: Date; last_ok_at: Date; last_error: string; last_error_at: Date; deep_at: Date }>("SELECT * FROM voice_provider_checks WHERE provider='plivo'");
      expect(check).toMatchObject({ read_to: to, last_error: 'sign_in_failed' });
      expect(check.last_ok_at.getTime()).toBeGreaterThanOrEqual(check.last_error_at.getTime());
      expect(check.deep_at).toBeInstanceOf(Date);
      expect((await providerCheckState()).readTo).toEqual(to);
    });

    it('voiceProvenSql says what voiceConfirmation says, for every kind of call and every state of the check', async () => {
      const { id } = await line(a);
      const ended = (seconds: number, over: Row = {}) => call(a, id, { started_at: ago(seconds + 70), answered_at: ago(seconds + 60), ended_at: ago(seconds), last_event_at: ago(seconds), ...over });
      await ended(600); await ended(890); await ended(910); await ended(3600); await ended(7200);
      await ended(3600, { provider_confirmed_at: ago(3000) });
      await ended(3600, { channel: 'web_test', remote_phone: null });
      await call(a, id, { ...live, started_at: ago(100), answered_at: ago(90), last_event_at: ago(90) });
      await call(a, id, { ...live, started_at: ago(100), answered_at: ago(90), last_event_at: ago(90), provider_confirmed_at: ago(10) });
      // ca3-c: a call we made that nobody answered is never called "not confirmed"; one that was answered is.
      const out = { direction: 'outbound', purpose: 'service', status: 'failed' };
      await ended(3600, { ...out, answered_at: null, duration_seconds: null });
      await ended(3600, out);
      const seen = new Set<VoiceConfirmation>();
      for (const checkedTo of [null, ago(10_000), ago(5400), ago(1800), ago(0)]) {
        const rows = await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => tx.$queryRaw<(ConfirmableCall & { proven: boolean; now: Date })[]>(
          Prisma.sql`SELECT c.channel, c.direction, c.status, c.answered_at, c.ended_at, c.provider_confirmed_at, ${voiceProvenSql('c')} AS proven, now() AS now
            FROM voice_calls c WHERE c.account_id=${a.accountId}::uuid`), getWorkerPrisma());
        expect(rows).toHaveLength(11);
        for (const r of rows) {
          const said = voiceConfirmation(r, r.now, checkedTo);
          expect(r.proven).toBe(said === 'confirmed' || said === 'not_needed');
          seen.add(said);
        }
      }
      expect([...seen].sort()).toEqual(['cannot_check', 'confirmed', 'not_confirmed', 'not_needed', 'waiting']);
    });
  });
});
