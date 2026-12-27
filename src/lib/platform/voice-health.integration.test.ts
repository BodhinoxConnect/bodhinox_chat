// ca1-d: Voice health and the voice alert numbers on a real PostgreSQL. crm_ops_voice(), crm_platform_voice_summary() and
// crm_platform_voice_problems() read calls, receipts and reply times across workspaces, follow the rule of
// src/lib/voice/confirmation.ts, never hand on a phone number, and only the intended roles may run them. Runs only against
// an isolated *test* database. Other suites' rows are left alone: counts are compared with a baseline.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { disconnectDatabases, getAuthPrisma, getPlatformPrisma, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { deepHealth, readVoiceOps, voiceFailures, type VoiceOpsRow } from '@/lib/ops/health';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { RECORD_DELAY_SECONDS, voiceConfirmation } from '@/lib/voice/confirmation';
import { platformVoiceProblems, platformVoiceSummary } from './db';

const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await fixtureOwnerPool().query(sql, args)).rows as T[];
const digits = () => String(randomInt(10_000_000, 99_999_999));
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const CALLER = `9190${digits()}`;

interface CallInput { status?: string; channel?: string; endedMin?: number | null; startedMin?: number; confirmed?: boolean; reason?: string | null; answered?: boolean }

describe.skipIf(!fixtureDatabaseUrls() || !platformUrl)('Voice health on PostgreSQL (ca1-d)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  let check: Record<string, unknown> | undefined;
  let before: VoiceOpsRow;
  const receipts: string[] = [];
  const numbers: string[] = [CALLER];
  const accounts = () => [a.accountId, b.accountId];

  const line = async (t: TenantFixture, status = 'active') => {
    const number = `9180${digits()}`;
    numbers.push(number);
    return (await q<{ id: string }>(`INSERT INTO voice_lines(account_id,label,phone_number,sip_trunk_id,status) VALUES($1,'Line',$2,$3,$4) RETURNING id::text`,
      [t.accountId, number, `ST_${randomUUID()}`, status]))[0].id;
  };
  const call = async (t: TenantFixture, o: CallInput = {}) => {
    const ended = o.endedMin === null ? null : ago(o.endedMin ?? 30), started = ago(o.startedMin ?? (o.endedMin ?? 30) + 2);
    const status = o.status ?? 'completed', answered = o.answered ?? ['completed', 'in_progress'].includes(status);
    return (await q<{ id: string }>(`INSERT INTO voice_calls(account_id,channel,direction,status,remote_phone,livekit_call_id,max_call_seconds,started_at,answered_at,ended_at,
        provider_confirmed_at,end_reason) VALUES($1,$2,'inbound',$3,$4,$5,60,$6,$7,$8,$9,$10) RETURNING id::text`,
    [t.accountId, o.channel ?? 'pstn', status, CALLER, randomUUID(), started, answered ? started : null, ended, o.confirmed ? new Date() : null, o.reason ?? null]))[0].id;
  };
  const receipt = async (o: { lineId: string; outcome?: string; expected?: boolean; code?: number; callId?: string; uuid?: string; source?: string; processedMin?: number }) => {
    const [{ id }] = await q<{ id: string }>(`INSERT INTO voice_webhook_receipts(source,dedupe_key,call_uuid,direction,line_id,call_id,initiated_at,ended_at,hangup_code,outcome,row_expected,
        received_at,processed_at) VALUES($1,$2,$3,'inbound',$4,$5,$6,$6,$7,$8,$9,$6,$6) RETURNING id::text`,
    [o.source ?? 'record', randomBytes(32).toString('hex'), o.uuid ?? randomUUID(), o.lineId, o.callId ?? null, ago(o.processedMin ?? 5), o.code ?? 4000, o.outcome ?? 'unseen', o.expected ?? null]);
    receipts.push(id);
  };
  const readTo = (at: Date | null) => q(`INSERT INTO voice_provider_checks(provider,read_to,last_ok_at) VALUES('plivo',$1,now())
    ON CONFLICT (provider) DO UPDATE SET read_to=$1, last_ok_at=now()`, [at]);
  const ops = async () => { const row = await readVoiceOps(getPlatformPrisma()); expect(row).not.toBeNull(); return row!; };
  const mine = async () => (await platformVoiceProblems(100)).filter((p) => p.accountId && accounts().includes(p.accountId));

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'voicehealth' }));
    check = (await q("SELECT * FROM voice_provider_checks WHERE provider='plivo'"))[0];
  }, 60_000);
  beforeEach(async () => { await readTo(ago(1)); before = await ops(); });
  afterEach(async () => {
    await q('DELETE FROM voice_webhook_receipts WHERE id=ANY($1::uuid[])', [receipts.splice(0)]);
    for (const table of ['voice_calls', 'voice_lines']) await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [accounts()]);
  });
  afterAll(async () => {
    if (a) {
      await q("DELETE FROM voice_provider_checks WHERE provider='plivo'");
      if (check) await q('INSERT INTO voice_provider_checks(provider,read_to,last_ok_at,last_error,last_error_at,deep_at,deep_to) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [check.provider, check.read_to, check.last_ok_at, check.last_error, check.last_error_at, check.deep_at, check.deep_to]);
      await cleanupTenants(accounts());
    }
    await closeFixture();
    await disconnectDatabases();
  });

  it('the database and confirmation.ts judge every call the same, also at the borders', async () => {
    await line(a);
    const to = ago(60);
    await readTo(to);
    const base = (await platformVoiceSummary()).week;
    const inputs: CallInput[] = [{ endedMin: 14 }, { endedMin: 16 }, { endedMin: 64 }, { endedMin: 66 }, { endedMin: 300 }, { endedMin: 300, confirmed: true },
      { endedMin: 300, channel: 'web_test' }, { endedMin: null, status: 'ringing', startedMin: 1 }];
    const expected = { confirmed: 0, not_confirmed: 0, cannot_check: 0, waiting: 0, not_needed: 0 };
    for (const input of inputs) {
      await call(a, input);
      expected[voiceConfirmation({ channel: input.channel ?? 'pstn', direction: 'inbound', status: input.status ?? 'completed', answered_at: null, ended_at: input.endedMin === null ? null : ago(input.endedMin!),
        provider_confirmed_at: input.confirmed ? new Date() : null }, new Date(), new Date(to.getTime() - RECORD_DELAY_SECONDS * 1000))]++;
    }
    expect(expected).toEqual({ confirmed: 1, not_confirmed: 2, cannot_check: 2, waiting: 2, not_needed: 1 });
    const { week } = await platformVoiceSummary();
    expect({ confirmed: week.confirmed - base.confirmed, not_confirmed: week.notConfirmed - base.notConfirmed, cannot_check: week.cannotCheck - base.cannotCheck })
      .toEqual({ confirmed: 1, not_confirmed: 2, cannot_check: 2 });
    // The alert sees only the one whose end was 15 to 75 minutes ago and is covered by the records.
    expect((await ops()).unconfirmed1h - before.unconfirmed1h).toBe(1);
    expect((await mine()).filter((p) => p.kind === 'not_confirmed')).toHaveLength(2);
  });

  it('an unconfirmed call raises once the records are read past its end, not before', async () => {
    await line(a);
    await call(a, { endedMin: 30 });
    await readTo(ago(34));
    expect((await ops()).unconfirmed1h).toBe(before.unconfirmed1h);
    await readTo(ago(1));
    const now = await ops();
    expect(now.unconfirmed1h).toBe(before.unconfirmed1h + 1);
    expect(voiceFailures(now)).toContain('voice_unconfirmed');
  });

  it('old records matter only while a line is active', async () => {
    await readTo(ago(20));
    await line(a, 'pending');
    await line(a, 'paused');
    expect((await ops()).activeLines).toBe(before.activeLines);
    await line(b);
    const late = await ops();
    expect(late.activeLines).toBe(before.activeLines + 1);
    expect(late.readToAgeS).toBeGreaterThanOrEqual(1199);
    expect(voiceFailures(late)).toContain('voice_provider_check');
    await readTo(null);
    expect((await ops()).readToAgeS).toBeNull();
  });

  it('counts a call we missed only when a row was expected, once for a record and a webhook of the same call', async () => {
    const id = await line(a), uuid = randomUUID();
    await receipt({ lineId: id, expected: true, uuid });
    await receipt({ lineId: id, expected: true, uuid, source: 'webhook' });
    await receipt({ lineId: id, expected: false });
    await receipt({ lineId: id, expected: true, processedMin: 70 });
    await receipt({ lineId: id, outcome: 'not_active', code: 4590 });
    const now = await ops();
    expect(now.unseen1h - before.unseen1h).toBe(1);
    expect(now.indiaBlock1h - before.indiaBlock1h).toBe(1);
    const rows = await mine();
    expect(rows.map((p) => p.kind).sort()).toEqual(['india_block', 'unseen', 'unseen', 'unseen']);
    expect(rows.find((p) => p.callUuid === uuid)).toMatchObject({ accountId: a.accountId, callId: null, rowExpected: true, answered: false, providerCode: 4000 });
  });

  it('a phone call refused as busy alerts and is counted; a browser test call is neither', async () => {
    await line(a);
    const { busy } = (await platformVoiceSummary()).day;
    await call(a, { channel: 'web_test', status: 'failed', reason: 'platform_busy', endedMin: 2 });
    expect((await ops()).busy1h).toBe(before.busy1h);
    expect((await platformVoiceSummary()).day.busy).toBe(busy);
    await call(a, { status: 'missed', reason: 'platform_busy', endedMin: 2 });
    expect((await ops()).busy1h).toBe(before.busy1h + 1);
    expect((await platformVoiceSummary()).day.busy).toBe(busy + 1);
  });

  it('a call the sweep should have closed over 5 minutes ago is stuck; one it is only due for is not', async () => {
    await call(a, { status: 'ringing', endedMin: null, startedMin: 6 }); // the sweep's 90 s + 5 min = 6.5 min
    expect((await ops()).stuck).toBe(before.stuck);
    await call(b, { status: 'ringing', endedMin: null, startedMin: 7 });
    await call(b, { status: 'in_progress', endedMin: null, startedMin: 12, channel: 'web_test' });
    expect((await ops()).stuck).toBe(before.stuck + 2);
  });

  it('reads reply times of both workspaces, and the page never carries a phone number', async () => {
    const base = (await platformVoiceSummary()).reply.calls;
    for (const [t, p50] of [[a, 800], [b, 1200]] as const) {
      const id = await call(t, { confirmed: true });
      await q('INSERT INTO voice_call_metrics(account_id,call_id,reply_p50_ms,reply_p95_ms) VALUES($1,$2,$3,$4)', [t.accountId, id, p50, p50 * 2]);
    }
    const id = await line(a);
    await receipt({ lineId: id, expected: true });
    await receipt({ lineId: id, outcome: 'disagrees', callId: await call(a, { status: 'unknown' }) });
    const summary = await platformVoiceSummary();
    expect(summary.reply.calls).toBe(base + 2);
    if (base === 0) expect(summary.reply).toEqual({ calls: 2, p50Ms: 1000, p95Ms: 2000 });
    const text = JSON.stringify([summary, await platformVoiceProblems(100)]);
    for (const number of numbers) expect(text).not.toContain(number);
  });

  it('the deep health check shows voice as degraded at most', async () => {
    await line(a);
    await call(a, { status: 'missed', reason: 'platform_busy', endedMin: 2 });
    const health = await deepHealth();
    expect(health.checks.voice).toMatchObject({ ok: false, busy1h: before.busy1h + 1 });
    if (health.checks.worker?.ok) expect(health.status).toBe('degraded');
    expect(JSON.stringify(health)).not.toContain(a.accountId);
  });

  it('only the platform role runs the console functions; platform and worker run the alert function', async () => {
    expect(await readVoiceOps(getWorkerPrisma())).not.toBeNull();
    for (const db of [getPrisma(), getAuthPrisma()]) expect(await readVoiceOps(db)).toBeNull();
    for (const db of [getPrisma(), getAuthPrisma(), getWorkerPrisma()]) {
      await expect(db.$queryRaw`SELECT crm_platform_voice_summary()`).rejects.toThrow(/permission denied/);
      await expect(db.$queryRaw`SELECT * FROM crm_platform_voice_problems(1)`).rejects.toThrow(/permission denied/);
    }
    for (const table of ['voice_webhook_receipts', 'voice_provider_checks'])
      await expect(getPlatformPrisma().$queryRawUnsafe(`SELECT 1 FROM ${table}`)).rejects.toThrow(/permission denied/);
  });
});
