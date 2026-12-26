// ca3-b on PostgreSQL, as the worker role: what the phone company's answer changes in a workspace, and what it never changes. The phone
// company is the fake, or a stubbed fetch where the whole job runs. Every id and number is invented.
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, type TenantFixture } from '@/test/tenancy/fixtures';
import { q } from '@/test/tenancy/voice';
import { resetVoiceLineCheckScheduleForTests, runVoiceLineCheck, scheduleVoiceLineChecks } from './line-check';
import { fakeProvider, type FakeProvider } from './telephony/fake-provider';
import type { NumberProvider } from './telephony/provider';

const STAFF = 'line-check@example.invalid', REASON = 'Written by a database test';
const AUTH_ID = 'MATESTTESTTESTTEST00', TOKEN = 'test-plivo-token-000000000000000000000000';
const DAY = 86_400_000;
const lease = () => {};

describe.skipIf(!fixtureDatabaseUrls())('the voice.line_check job on PostgreSQL (ca3-b)', { timeout: 60_000 }, () => {
  let a: TenantFixture, b: TenantFixture, plivo: FakeProvider;
  let logged: string[], secrets: string[];

  /** Ids nobody else has. Each is looked for in the logs after the test. */
  const id = (start: string) => { const made = `${start}${randomUUID().replaceAll('-', '').slice(0, 18).toUpperCase()}`; secrets.push(made); return made; };
  async function link(t: TenantFixture, sub = id('SA'), application: string | null = id('CA')) {
    await q('SELECT crm_platform_voice_provider_link($1, $2, $3, $4, $5)', [t.accountId, sub, application, STAFF, REASON]);
    return { sub, application: application!, key: `${sub}/${application}` };
  }
  async function newLine(t: TenantFixture, removedDaysAgo: number | null = null, number = `9122${String(randomInt(1e8)).padStart(8, '0')}`) {
    secrets.push(number);
    const [line] = await q<{ id: string }>(`INSERT INTO voice_lines(account_id, label, phone_number, sip_trunk_id, deleted_at)
      VALUES($1, 'Front desk', $2, $3, now() - make_interval(days => $4)) RETURNING id::text`, [t.accountId, number, id('ST_'), removedDaysAgo]);
    return { id: line.id, number };
  }
  async function newRequest(t: TenantFixture, ...steps: string[]) {
    const [row] = await q<{ id: string }>(`INSERT INTO voice_line_requests(account_id, label, legal_name, document_type, emergency_ack_at)
      VALUES($1, 'Front desk', 'Test Traders', 'gst', now()) RETURNING id::text`, [t.accountId]);
    for (const step of steps) await q('UPDATE voice_line_requests SET status = $2 WHERE id = $1', [row.id, step]);
    return row.id;
  }
  const request = async (requestId: string) => (await q<{ status: string; reason_code: string | null }>(
    'SELECT status, reason_code FROM voice_line_requests WHERE id = $1', [requestId]))[0];
  const account = async (t: TenantFixture) => (await q<{ kyc_status: string; last_error: string | null; checked: boolean }>(
    'SELECT kyc_status, last_error, checked_at IS NOT NULL AS checked FROM voice_provider_accounts WHERE account_id = $1', [t.accountId]))[0];
  const released = async (lineId: string) => (await q<{ r: boolean }>('SELECT provider_released_at IS NOT NULL AS r FROM voice_lines WHERE id = $1', [lineId]))[0].r;
  const items = (t: TenantFixture, kind: string) => q<{ source_ref: string; detail: Record<string, unknown>; status: string }>(
    'SELECT source_ref, detail, status FROM billing_reconciliation_items WHERE account_id = $1 AND kind = $2 ORDER BY opened_at, source_ref', [t.accountId, kind]);
  const check = (t: TenantFixture, provider: NumberProvider | null = plivo, now?: Date) => runVoiceLineCheck(t.accountId, lease, provider, now);
  const everything = (t: TenantFixture) => Promise.all(['voice_provider_accounts', 'voice_line_requests', 'voice_lines', 'audit_logs', 'billing_reconciliation_items']
    .map((table) => q(`SELECT to_jsonb(x) AS row FROM ${table} x WHERE account_id = $1 ORDER BY to_jsonb(x)::text`, [t.accountId])));

  beforeAll(async () => { ({ a, b } = await createTenantPair()); });
  afterAll(async () => { await cleanupTenants([a.accountId, b.accountId]); await closeFixture(); await disconnectDatabases(); });
  beforeEach(() => {
    plivo = fakeProvider(); logged = []; secrets = [AUTH_ID, TOKEN];
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    vi.stubEnv('APP_ENV', '');
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map((arg) => arg instanceof Error ? `${arg.stack}` : JSON.stringify(arg)).join(' ')); });
  });
  afterEach(async () => {
    vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals();
    for (const secret of secrets) expect(logged.join('\n')).not.toContain(secret);
    const ids = [a.accountId, b.accountId];
    for (const table of ['voice_line_requests', 'voice_provider_accounts', 'voice_lines', 'billing_reconciliation_items', 'account_lifecycle'])
      await q(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [ids]);
    await q("DELETE FROM jobs WHERE type = 'voice.line_check'");
  });

  it('runs from the schedule to an approved request, for the right workspace only', async () => {
    const own = await link(a), other = await link(b);
    const mine = await newRequest(a, 'checking'), theirs = await newRequest(b, 'checking');
    vi.stubEnv('PLIVO_AUTH_ID', AUTH_ID); vi.stubEnv('PLIVO_AUTH_TOKEN', TOKEN);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const [found, status] = url.endsWith(`/${own.application}?subaccount=${own.sub}`) ? [own, 'accepted'] : [other, 'submitted'];
      return new Response(JSON.stringify({ compliance: { compliance_id: found.application, status } }));
    }));
    resetVoiceLineCheckScheduleForTests();
    expect(await scheduleVoiceLineChecks()).toBeGreaterThanOrEqual(2);
    expect(await scheduleVoiceLineChecks()).toBe(0);
    const jobs = await q<Job & { dedupe_key: string }>("SELECT * FROM jobs WHERE type = 'voice.line_check' AND tenant_id = ANY($1::uuid[])", [[a.accountId, b.accountId]]);
    expect(jobs.map((job) => job.dedupe_key.split(':')[2][0])).toEqual(['h', 'h']);
    expect(jobs.map((job) => job.payload)).toEqual([{}, {}]);
    for (const job of jobs) await handleJob(job, lease);
    expect(await request(mine)).toEqual({ status: 'approved', reason_code: null });
    expect(await account(a)).toEqual({ kyc_status: 'accepted', last_error: null, checked: true });
    expect(await request(theirs)).toEqual({ status: 'checking', reason_code: null });
    expect(await account(b)).toEqual({ kyc_status: 'submitted', last_error: null, checked: true });
  });

  it('is queued once a day without an open request, and not at all while off or without credentials', async () => {
    await newLine(a);
    const queued = async (now: number) => { resetVoiceLineCheckScheduleForTests(); await scheduleVoiceLineChecks(now);
      return (await q<{ k: string }>("SELECT dedupe_key AS k FROM jobs WHERE type = 'voice.line_check' AND tenant_id = $1", [a.accountId])).map((job) => job.k); };
    const morning = Date.UTC(2027, 5, 1, 4);
    expect(await queued(morning)).toEqual([]);
    vi.stubEnv('PLIVO_AUTH_ID', AUTH_ID); vi.stubEnv('PLIVO_AUTH_TOKEN', TOKEN);
    vi.stubEnv('APP_ENV', 'staging');
    expect(await queued(morning)).toEqual([]);
    vi.stubEnv('APP_ENV', ''); vi.stubEnv('VOICE_LINES_ENABLED', 'false');
    expect(await queued(morning)).toEqual([]);
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    expect(await queued(morning)).toHaveLength(1);
    expect(await queued(morning + 5 * 3_600_000)).toHaveLength(1);
    expect(await queued(morning + DAY)).toHaveLength(2);
  });

  it('changes nothing while off or not configured', async () => {
    const own = await link(a);
    plivo.applications.set(own.key, 'accepted');
    await newRequest(a, 'checking'); await newLine(a, 9);
    await q("INSERT INTO account_lifecycle(account_id, status, deletion_requested_at, purge_after) VALUES($1, 'closing', now(), now() + interval '30 days')", [a.accountId]);
    const before = await everything(a);
    await check(a, null);
    vi.stubEnv('VOICE_LINES_ENABLED', '');
    await check(a);
    expect(plivo.asked).toEqual([]);
    expect(await everything(a)).toEqual(before);
  });

  it('approves a request in checking only', async () => {
    const own = await link(a);
    plivo.applications.set(own.key, 'accepted');
    for (const steps of [[], ['checking', 'needs_customer'], ['checking', 'approved']]) {
      const made = await newRequest(a, ...steps);
      await check(a);
      expect((await request(made)).status, steps.join()).toBe(steps.at(-1) ?? 'submitted');
      await q('DELETE FROM voice_line_requests WHERE id = $1', [made]);
    }
  });

  it('gives a rejected application back to the customer without a reason, and leaves the other states to staff', async () => {
    const own = await link(a), made = await newRequest(a, 'checking');
    for (const status of ['draft', 'submitted', 'suspended', 'expired'] as const) {
      plivo.applications.set(own.key, status);
      await check(a);
      expect((await request(made)).status, status).toBe('checking');
    }
    plivo.applications.set(own.key, 'rejected');
    await check(a);
    expect(await request(made)).toEqual({ status: 'needs_customer', reason_code: null });
  });

  it('keeps everything after an error, and forgets an application Plivo does not know', async () => {
    const own = await link(a), made = await newRequest(a, 'checking'), line = await newLine(a, 9);
    for (const error of ['sign_in_failed', 'too_many', 'unavailable', 'bad_reply'] as const) {
      plivo.applications.set(own.key, { error }); plivo.numbers.set(line.number, { error });
      await check(a);
      expect(await account(a)).toEqual({ kyc_status: 'unknown', last_error: error, checked: false });
    }
    // Only an odd reply lets the run ask about the number too.
    expect(plivo.asked).toEqual(['kyc', 'kyc', 'kyc', 'kyc', line.number]);
    expect(logged).toHaveLength(4);
    expect((await request(made)).status).toBe('checking');
    expect(await released(line.id)).toBe(false);
    expect(await items(a, 'line_left')).toEqual([]);
    plivo.applications.delete(own.key);
    await check(a);
    expect(await account(a)).toEqual({ kyc_status: 'unknown', last_error: 'not_found', checked: true });
    plivo.applications.set(own.key, 'accepted'); plivo.numbers.set(line.number, own.sub);
    await check(a);
    expect(await account(a)).toEqual({ kyc_status: 'accepted', last_error: null, checked: true });
  });

  it('asks outside any transaction, and drops the answer when staff linked other ids meanwhile', async () => {
    const old = await link(a), made = await newRequest(a, 'checking');
    let open = -1;
    const slow: NumberProvider = { ...plivo, kyc: async () => {
      open = (await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'")).length;
      await link(a, old.sub, id('CA'));
      return { status: 'accepted' };
    } };
    await check(a, slow);
    expect(open).toBe(0);
    expect(await account(a)).toEqual({ kyc_status: 'unknown', last_error: null, checked: false });
    expect((await request(made)).status).toBe('checking');
  });

  it('marks a removed number as given back once, only when it is not there', async () => {
    const own = await link(a, undefined, null), gone = await newLine(a, 1), kept = await newLine(a, 1), used = await newLine(a);
    plivo.numbers.set(kept.number, own.sub);
    await check(a); await check(a);
    expect(plivo.asked.filter((asked) => asked === gone.number)).toHaveLength(1);
    expect(await Promise.all([gone, kept, used].map((line) => released(line.id)))).toEqual([true, false, false]);
    expect(await q("SELECT resource_id, metadata FROM audit_logs WHERE account_id = $1 AND action = 'voice.line.provider_released'", [a.accountId]))
      .toEqual([{ resource_id: gone.id, metadata: { via: 'line_check' } }]);
    // One day is not forgotten yet.
    expect(await items(a, 'line_left')).toEqual([]);
  });

  it('tells staff once about a number left at Plivo for 3 days, unless it is in use again', async () => {
    const own = await link(a, undefined, null), left = await newLine(a, 3), again = await newLine(a, 3);
    await newLine(a, null, again.number);
    for (const line of [left, again]) plivo.numbers.set(line.number, own.sub);
    await check(a);
    await q("UPDATE billing_reconciliation_items SET status = 'resolved', resolved_at = now(), resolved_by_email = $2, resolution_note = 'x' WHERE account_id = $1", [a.accountId, STAFF]);
    await check(a);
    expect(await items(a, 'line_left')).toMatchObject([{ source_ref: `${left.id}:removed`, status: 'resolved',
      detail: { reason: 'removed', workspace_id: a.accountId, line_id: left.id, subaccount_id: own.sub, last4: left.number.slice(-4) } }]);
    expect(JSON.stringify(await items(a, 'line_left'))).not.toContain(left.number);
  });

  it('tells staff about every number of a workspace that is being deleted, our own form of line too', async () => {
    const live = await newLine(a), removed = await newLine(a, 1), gone = await newLine(a, 1);
    plivo.numbers.set(removed.number, { error: 'bad_reply' });
    await q("INSERT INTO account_lifecycle(account_id, status, deletion_requested_at, purge_after) VALUES($1, 'closing', now(), now() + interval '30 days')", [a.accountId]);
    await check(a); await check(a);
    expect((await items(a, 'line_left')).map((item) => item.source_ref).sort()).toEqual([`${live.id}:closing`, `${removed.id}:closing`].sort());
    expect(await released(gone.id)).toBe(true);
    // Without a sub-account there is no place a live number should be in.
    expect(plivo.asked).not.toContain(live.number);
    expect(await items(a, 'line_provider_mismatch')).toEqual([]);
  });

  it('tells staff once per change about a number in the wrong place', async () => {
    const own = await link(a, undefined, null), line = await newLine(a), wrong = id('SA');
    const found = async () => (await items(a, 'line_provider_mismatch')).map((item) => item.detail.found);
    const place = async (where: string | null | undefined, minute: number) => {
      if (where === undefined) plivo.numbers.delete(line.number); else plivo.numbers.set(line.number, where);
      for (const more of [0, 1]) await check(a, plivo, new Date(Date.now() + (minute * 10 + more) * 60_000));
    };
    await place(own.sub, 1);
    expect(await found()).toEqual([]);
    await place(wrong, 2);
    expect(await found()).toEqual([wrong]);
    await q("UPDATE billing_reconciliation_items SET status = 'resolved', resolved_at = now(), resolved_by_email = $2, resolution_note = 'x' WHERE account_id = $1", [a.accountId, STAFF]);
    await place(wrong, 3);
    expect(await found()).toEqual([wrong]);
    await place(undefined, 4);
    expect(await found()).toEqual([wrong, 'not_ours']);
    await place(null, 5); await place(own.sub, 6);
    expect(await found()).toEqual([wrong, 'not_ours', 'main_account']);
    // The same fault again after it was right is a new change.
    await place(wrong, 7);
    expect(await found()).toEqual([wrong, 'not_ours', 'main_account', wrong]);
    expect(await released(line.id)).toBe(false);
    expect((await q<{ status: string }>('SELECT status FROM voice_lines WHERE id = $1', [line.id]))[0].status).toBe('pending');
  });

  it('tells staff once each time an application is no longer accepted', async () => {
    const own = await link(a);
    const now = async (status: 'accepted' | 'suspended' | 'expired', minute: number) => { plivo.applications.set(own.key, status);
      for (const more of [0, 1]) await check(a, plivo, new Date(Date.now() + (minute * 10 + more) * 60_000)); };
    await now('suspended', 1);
    expect(await items(a, 'line_provider_mismatch')).toEqual([]);
    await now('accepted', 2); await now('suspended', 3); await now('expired', 4); await now('accepted', 5); await now('suspended', 6);
    expect((await items(a, 'line_provider_mismatch')).map((item) => item.detail)).toEqual(
      ['suspended', 'suspended'].map((kyc_status) => ({ reason: 'kyc', workspace_id: a.accountId, kyc_status })));
    expect(await items(b, 'line_provider_mismatch')).toEqual([]);
  });
});
