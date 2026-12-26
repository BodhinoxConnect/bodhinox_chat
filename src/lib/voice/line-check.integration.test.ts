// ca3-b on PostgreSQL, as the worker role: what the phone company's answer changes in a workspace, and what it never changes. The phone
// company is the fake, or a stubbed fetch where the whole job runs. Every id and number is invented.
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { runWorkspacePurge } from '@/lib/privacy/workspace-purge';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { q } from '@/test/tenancy/voice';
import { resetVoiceLineCheckScheduleForTests, runVoiceLineCheck, scheduleVoiceLineChecks } from './line-check';
import { cancelLineRequest } from './line-requests';
import { setVoiceLineRelease } from './settings';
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
  const left = async (t: TenantFixture) => Object.fromEntries((await items(t, 'line_left')).map((item) => [item.source_ref, item.detail]));
  const resolve = (t: TenantFixture) => q("UPDATE billing_reconciliation_items SET status = 'resolved', resolved_at = now(), resolved_by_email = $2, resolution_note = 'x' WHERE account_id = $1 AND status = 'open'",
    [t.accountId, STAFF]);
  const releases = async (t: TenantFixture) => (await q<{ id: string }>("SELECT resource_id AS id FROM audit_logs WHERE account_id = $1 AND action = 'voice.line.provider_released'",
    [t.accountId])).map((row) => row.id);
  const closing = (t: TenantFixture) => q(`INSERT INTO account_lifecycle(account_id, status, deletion_requested_at, purge_after) VALUES($1, 'closing', now(), now() + interval '30 days')
    ON CONFLICT (account_id) DO UPDATE SET status = 'closing', deletion_requested_at = now(), purge_after = excluded.purge_after`, [t.accountId]);
  const idle = async () => (await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'")).length;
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
    for (const table of ['voice_line_requests', 'voice_provider_accounts', 'voice_lines', 'billing_reconciliation_items', 'account_lifecycle', 'audit_logs'])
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
    await closing(a);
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
    // Only the odd reply is about the number itself, and it was removed long ago.
    expect(Object.keys(await left(a))).toEqual([`${line.id}:removed:unreadable`]);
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
      open = await idle();
      await link(a, old.sub, id('CA'));
      return { status: 'accepted' };
    } };
    await check(a, slow);
    expect(open).toBe(0);
    expect(await account(a)).toEqual({ kyc_status: 'unknown', last_error: null, checked: false });
    expect((await request(made)).status).toBe('checking');
  });

  it('marks a removed number as given back only when staff have confirmed that Plivo does not have it', async () => {
    const own = await link(a, undefined, null), gone = await newLine(a, 1), kept = await newLine(a, 1), used = await newLine(a);
    plivo.numbers.set(kept.number, own.sub); plivo.numbers.set(used.number, own.sub);
    await check(a); await check(a);
    expect(await released(gone.id)).toBe(false);
    expect(await left(a)).toEqual({ [`${gone.id}:not_found`]: expect.objectContaining({ reason: 'not_found', place: 'not_found', last4: gone.number.slice(-4),
      to_do: expect.stringContaining('really not rented any more') }) });
    await resolve(a);
    // Resolved, but Plivo cannot be read now: nothing.
    plivo.numbers.set(gone.number, { error: 'unavailable' });
    await check(a);
    expect(await released(gone.id)).toBe(false);
    plivo.numbers.delete(gone.number);
    await check(a); await check(a);
    expect(await Promise.all([gone, kept, used].map((line) => released(line.id)))).toEqual([true, false, false]);
    expect(await releases(a)).toEqual([gone.id]);
  });

  it('forgets the confirmation when Plivo shows the number again', async () => {
    const own = await link(a, undefined, null), line = await newLine(a, 3);
    await check(a);
    await resolve(a);
    plivo.numbers.set(line.number, own.sub);
    await check(a);
    expect(Object.keys(await left(a)).sort()).toEqual([`${line.id}:not_found`, `${line.id}:removed`]);
    plivo.numbers.delete(line.number);
    const later = new Date(Date.now() + 60_000);
    await check(a, plivo, later); await check(a);
    expect(await released(line.id)).toBe(false);
    expect(Object.keys(await left(a))).toContain(`${line.id}:not_found:${later.toISOString()}`);
    expect(await items(a, 'line_left')).toHaveLength(3);
    await resolve(a);
    await check(a);
    expect(await released(line.id)).toBe(true);
  });

  it('warns staff when a removed number is held by someone else, and never says by whom', async () => {
    const own = await link(a, undefined, null), theirs = await link(b, undefined, null), line = await newLine(a, 3), main = await newLine(a, 3), linked = await newLine(a, 3);
    await newLine(b, null, line.number); await newLine(b, null, linked.number);
    plivo.numbers.set(line.number, theirs.sub); plivo.numbers.set(main.number, null); plivo.numbers.set(linked.number, own.sub);
    await closing(a);
    await check(a);
    const found = Object.values(await left(a));
    expect(found).toHaveLength(6);
    for (const detail of found) expect(detail).toMatchObject({ subaccount_id: own.sub, to_do: expect.stringMatching(/^Do NOT give this number back/),
      ...(detail.line_id === line.id ? { place: 'other_subaccount', found_subaccount_id: theirs.sub, used_by_another_workspace: true }
        : detail.line_id === main.id ? { place: 'main_account', found_subaccount_id: null, used_by_another_workspace: false }
          : { place: 'expected', used_by_another_workspace: true }) });
    expect(JSON.stringify(found)).not.toContain(b.accountId);
    expect(await releases(a)).toEqual([]);
    // An open item follows the number, so that nobody acts on an old place.
    plivo.numbers.set(main.number, theirs.sub);
    await check(a);
    expect((await left(a))[`${main.id}:removed`]).toMatchObject({ place: 'other_subaccount', found_subaccount_id: theirs.sub });
  });

  it('corrects an open item when the number is in use here again, no longer in use, gone, and given back', async () => {
    const own = await link(a, undefined, null), line = await newLine(a, 3), key = `${line.id}:removed`;
    const item = async () => (await left(a))[key];
    plivo.numbers.set(line.number, own.sub);
    await check(a);
    expect(await item()).toMatchObject({ place: 'expected', to_do: expect.stringMatching(/^Still rented/) });
    const again = await newLine(a, null, line.number);
    await check(a);
    expect(await item()).toMatchObject({ place: 'in_use_here', to_do: expect.stringMatching(/^Do NOT .* in use again/) });
    await q('UPDATE voice_lines SET deleted_at = now() WHERE id = $1', [again.id]);
    plivo.numbers.set(line.number, { error: 'unavailable' });
    await check(a);
    expect(await item()).toMatchObject({ place: 'not_read' });
    plivo.numbers.set(line.number, own.sub);
    await check(a);
    expect(await item()).toMatchObject({ place: 'expected', to_do: expect.stringMatching(/^Still rented/) });
    plivo.numbers.delete(line.number);
    await check(a);
    expect(await item()).toMatchObject({ place: 'not_found', to_do: expect.stringContaining('really not rented') });
    await q("UPDATE billing_reconciliation_items SET status = 'resolved', resolved_at = now(), resolved_by_email = $2, resolution_note = 'x' WHERE source_ref = $1", [`${line.id}:not_found`, STAFF]);
    await check(a);
    expect(await released(line.id)).toBe(true);
    expect(await item()).toMatchObject({ place: 'given_back', to_do: expect.stringMatching(/^Already given back/) });
  });

  it('takes back the request of an open item when the deletion was cancelled, also when it is asked for again', async () => {
    const own = await link(a, undefined, null), line = await newLine(a);
    plivo.numbers.set(line.number, own.sub);
    const places = async () => (await items(a, 'line_left')).map((item) => item.detail.place);
    await closing(a);
    await check(a);
    expect(await places()).toEqual(['expected']);
    expect((await items(a, 'line_left'))[0].detail.to_do).toMatch(/^The workspace is being deleted, but this can still be cancelled\. Ask the customer first\./);
    await q("UPDATE account_lifecycle SET status = 'active', deletion_requested_at = NULL, purge_after = NULL WHERE account_id = $1", [a.accountId]);
    await check(a);
    expect(await places()).toEqual(['deletion_cancelled']);
    expect((await items(a, 'line_left'))[0].detail.to_do).toMatch(/was cancelled\. Do NOT give/);
    // Said once: the next check does not write it again.
    const version = () => q('SELECT xmin::text AS version FROM billing_reconciliation_items WHERE account_id = $1', [a.accountId]), before = await version();
    await check(a);
    expect(await version()).toEqual(before);
    await closing(a);
    await check(a);
    expect(await places()).toEqual(['deletion_cancelled', 'expected']);
    // Asked for once more, with no check in between.
    await closing(a);
    await check(a);
    expect(await places()).toEqual(['deletion_cancelled', 'deletion_cancelled', 'expected']);
  });

  it('never replaces a known place by an unreadable answer, and still warns when another workspace takes the number', async () => {
    const own = await link(a, undefined, null), theirs = await link(b, undefined, null), held = await newLine(a, 1), line = await newLine(a, 1);
    plivo.numbers.set(held.number, theirs.sub); plivo.numbers.set(line.number, own.sub);
    await closing(a);
    await check(a);
    const of = async (lineId: string) => Object.values(await left(a)).find((detail) => detail.line_id === lineId);
    const warning = await of(held.id);
    expect(warning).toMatchObject({ place: 'other_subaccount', found_subaccount_id: theirs.sub });
    for (const { number } of [held, line]) plivo.numbers.set(number, { error: 'bad_reply' });
    await check(a);
    expect(await of(held.id)).toEqual(warning);
    expect(await of(line.id)).toMatchObject({ place: 'expected', to_do: expect.stringMatching(/Ask the customer first/) });
    await newLine(b, null, line.number);
    await check(a);
    expect(await of(line.id)).toMatchObject({ place: 'expected', used_by_another_workspace: true, to_do: expect.stringMatching(/^Do NOT/) });
    for (const { id } of [held, line]) expect((await of(id))!.to_do).not.toContain('Ask the customer');
  });

  it('leaves an ended item alone, and writes an open one only when it changes', async () => {
    const own = await link(a, undefined, null), line = await newLine(a, 3);
    const rows = () => q("SELECT source_ref, xmin::text AS version, detail FROM billing_reconciliation_items WHERE account_id = $1 ORDER BY source_ref", [a.accountId]);
    await check(a);
    plivo.numbers.set(line.number, own.sub);
    await check(a);
    const ended = (await rows())[0];
    expect(ended).toMatchObject({ source_ref: `${line.id}:not_found`, detail: { ended_at: expect.any(String), to_do: expect.stringMatching(/shows this number again/) } });
    await closing(a);
    await check(a);
    const before = await rows();
    await check(a);
    expect(before).toHaveLength(3);
    expect(await rows()).toEqual(before);
    plivo.numbers.delete(line.number);
    await check(a);
    expect((await rows()).find((row) => row.source_ref === ended.source_ref)).toEqual(ended);
    expect(await rows()).toHaveLength(4);
  });

  it('tells staff after 3 days that the answer about a removed number cannot be read, and later still what it says', async () => {
    const own = await link(a, undefined, null), line = await newLine(a, 3), fresh = await newLine(a, 1);
    for (const { number } of [line, fresh]) plivo.numbers.set(number, { error: 'bad_reply' });
    await check(a); await check(a);
    expect(await left(a)).toEqual({ [`${line.id}:removed:unreadable`]: expect.objectContaining({ reason: 'removed', place: 'unreadable', to_do: expect.stringContaining('could not read') }) });
    await resolve(a);
    plivo.numbers.set(line.number, own.sub);
    await check(a);
    expect((await left(a))[`${line.id}:removed`]).toMatchObject({ place: 'expected', to_do: expect.stringContaining('Give the number back') });
  });

  it('asks about a number outside any transaction, and drops the answer when staff linked another sub-account meanwhile', async () => {
    const old = await link(a, undefined, null), line = await newLine(a), gone = await newLine(a, 9);
    const open: number[] = [], next = id('SA');
    const slow: NumberProvider = { ...plivo, number: async (phone) => {
      open.push(await idle());
      await link(a, next, null);
      return phone === line.number ? { subaccountId: old.sub } : 'not_ours';
    } };
    await check(a, slow);
    expect(open).toEqual([0, 0]);
    expect(await items(a, 'line_provider_mismatch')).toEqual([]);
    expect(await left(a)).toEqual({});
    expect(await released(gone.id)).toBe(false);
  });

  it('two runs at once open one item and write one audit row', async () => {
    // Without a linked sub-account there is no other row the runs could wait on.
    const line = await newLine(a, 1), other = await newLine(a, 1);
    const both = async () => {
      const db = await fixtureOwnerPool().connect();
      try {
        await db.query('BEGIN');
        await db.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [a.accountId]);
        const runs = [1, 2].map((minute) => check(a, plivo, new Date(Date.now() + minute * 60_000)));
        await vi.waitFor(async () => { expect(await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).toHaveLength(2); },
          { timeout: 5_000, interval: 20 });
        await db.query('COMMIT');
        await Promise.all(runs);
      } finally { db.release(); }
    };
    await both();
    const keys = [line, other].map(({ id: lineId }) => `${lineId}:not_found`).sort();
    expect(Object.keys(await left(a)).sort()).toEqual(keys);
    await resolve(a);
    await both();
    expect((await releases(a)).sort()).toEqual([line.id, other.id].sort());
    expect(Object.keys(await left(a)).sort()).toEqual(keys);
  });

  it('writes no audit row when the line was marked by someone else meanwhile', async () => {
    const line = await newLine(a, 1);
    await check(a);
    await resolve(a);
    const db = await fixtureOwnerPool().connect();
    try {
      await db.query('BEGIN');
      await db.query('UPDATE voice_lines SET provider_released_at = now() WHERE id = $1', [line.id]);
      const run = check(a);
      await vi.waitFor(async () => { expect(await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).toHaveLength(1); },
        { timeout: 5_000, interval: 20 });
      await db.query('COMMIT');
      await run;
    } finally { db.release(); }
    expect(await released(line.id)).toBe(true);
    expect(await releases(a)).toEqual([]);
  });

  it('a line removed during the question is judged as removed', async () => {
    await link(a, undefined, null);
    const line = await newLine(a);
    await check(a, { ...plivo, number: async () => { await q('UPDATE voice_lines SET deleted_at = now() WHERE id = $1', [line.id]); return 'not_ours'; } });
    expect(await items(a, 'line_provider_mismatch')).toEqual([]);
    expect(Object.keys(await left(a))).toEqual([`${line.id}:not_found`]);
    expect(await released(line.id)).toBe(false);
  });

  it('writes nothing for a workspace purged during the question', async () => {
    const extra = await createTenantPair({ label: 'linecheckpurge' }), c = extra.a;
    try {
      await newLine(c, 9);
      await q("INSERT INTO account_lifecycle(account_id, status, deletion_requested_at, purge_after) VALUES($1, 'closing', now() - interval '31 days', now() - interval '1 day')", [c.accountId]);
      let purged = '';
      await check(c, { ...plivo, number: async () => {
        purged = (await runWorkspacePurge(c.accountId, { ...process.env, WORKSPACE_PURGE_ENABLED: 'true' })).state;
        return 'not_ours';
      } });
      expect(purged).toBe('purged');
      expect(await q("SELECT 1 FROM billing_reconciliation_items WHERE detail->>'workspace_id' = $1 AND detail->>'reason' <> 'purged'", [c.accountId])).toEqual([]);
    } finally { await cleanupTenants([c.accountId, extra.b.accountId]); }
  });

  it('tells staff once about a number left at Plivo for 3 days, unless it is in use again', async () => {
    const own = await link(a, undefined, null), old = await newLine(a, 3), again = await newLine(a, 3);
    await newLine(a, null, again.number);
    for (const line of [old, again]) plivo.numbers.set(line.number, own.sub);
    await check(a);
    await resolve(a);
    await check(a);
    expect(await items(a, 'line_left')).toMatchObject([{ source_ref: `${old.id}:removed`, status: 'resolved',
      detail: { reason: 'removed', workspace_id: a.accountId, line_id: old.id, subaccount_id: own.sub, last4: old.number.slice(-4), place: 'expected' } }]);
    expect(JSON.stringify(await items(a, 'line_left'))).not.toContain(old.number);
  });

  it('tells staff about every number of a workspace that is being deleted, our own form of line too', async () => {
    const live = await newLine(a), removed = await newLine(a, 1), gone = await newLine(a, 1);
    plivo.numbers.set(removed.number, { error: 'bad_reply' });
    const keys = async () => Object.keys(await left(a)).filter((key) => key.includes(':closing:')).map((key) => key.split(':')[0]).sort();
    await closing(a);
    await check(a); await check(a);
    const every = [live.id, removed.id, gone.id].sort();
    expect(await keys()).toEqual(every);
    expect((await left(a))[Object.keys(await left(a)).find((key) => key.startsWith(`${live.id}:`))!]).toMatchObject({ reason: 'closing', place: 'not_read',
      to_do: expect.stringMatching(/^Plivo was not read\..*Ask the customer first/) });
    // Without a sub-account there is no place a live number should be in.
    expect(plivo.asked).not.toContain(live.number);
    expect(await items(a, 'line_provider_mismatch')).toEqual([]);
    // Cancelled and asked for again: a new item for every number that is still ours, not for the one confirmed as given back.
    await resolve(a);
    await q("UPDATE account_lifecycle SET status = 'active', deletion_requested_at = NULL, purge_after = NULL WHERE account_id = $1", [a.accountId]);
    await check(a);
    expect(await released(gone.id)).toBe(true);
    await closing(a);
    await check(a);
    expect(await keys()).toEqual([...every, live.id, removed.id].sort());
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
    await resolve(a);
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

  describe('what a customer wants of us', () => {
    const owner = () => ({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' as const });
    const wish = (line: { id: string; number: string }, wanted = true) => setVoiceLineRelease(owner(), line.id, wanted ? line.number.slice(-4) : null);
    const queued = () => q<Job & { run_at: Date }>("SELECT * FROM jobs WHERE type = 'voice.line_check' AND tenant_id = $1", [a.accountId]);
    const open = async () => (await items(a, 'line_left')).filter((item) => item.status === 'open');

    it('a number to give back: one item within about an hour, also with the switch off and without the phone company, and none twice', async () => {
      const own = await link(a), line = await newLine(a);
      await newLine(a);
      // The wish, and a change of mind within the hour, are one run.
      await wish(line); await wish(line, false); await wish(line);
      const [job, ...more] = await queued();
      expect(more).toEqual([]);
      expect(job.run_at.getTime()).toBeGreaterThan(Date.now());
      expect(job.run_at.getTime()).toBeLessThanOrEqual(Date.now() + 61 * 60_000);
      vi.stubEnv('VOICE_LINES_ENABLED', ''); vi.stubEnv('PLIVO_AUTH_ID', '');
      await handleJob(job, lease); await handleJob(job, lease);
      const [item, ...others] = await items(a, 'line_left');
      expect(others).toEqual([]);
      expect(item).toMatchObject({ status: 'open', source_ref: expect.stringContaining(`${line.id}:release_asked:`), detail: { reason: 'release_asked', line_id: line.id,
        subaccount_id: own.sub, last4: line.number.slice(-4), to_do: expect.stringMatching(/Confirm it with the owner first\..*pause and remove.*monthly price goes on/) } });
      expect(JSON.stringify(item)).not.toContain(line.number);
      // Staff closed it: the same wish is not told again.
      await resolve(a);
      await check(a);
      expect(await open()).toEqual([]);
    });

    it('is over when the owner keeps the number, and a later wish is a new item; a wish from before this was built is found by the daily run', async () => {
      const line = await newLine(a);
      await wish(line);
      await q("DELETE FROM jobs WHERE type = 'voice.line_check'");
      await check(a);
      const [first] = await open();
      await wish(line, false);
      expect(await queued()).toHaveLength(1);
      await check(a);
      expect(await open()).toEqual([]);
      expect(await q('SELECT resolved_by_email AS by FROM billing_reconciliation_items WHERE source_ref = $1', [first.source_ref])).toEqual([{ by: 'system' }]);
      await wish(line);
      // And changed again before the next run: only the last wish counts.
      await check(a); await wish(line, false); await wish(line); await check(a);
      expect(await open()).toHaveLength(1);
      expect((await open())[0].source_ref).not.toBe(first.source_ref);
    });

    it('a line that is removed at the same moment gets no item for the wish', async () => {
      const line = await newLine(a);
      await wish(line);
      const other = await fixtureOwnerPool().connect();
      try {
        await other.query('BEGIN');
        await other.query('UPDATE voice_lines SET deleted_at = now() WHERE id = $1', [line.id]);
        const running = check(a, null);
        await vi.waitFor(async () => expect(await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).not.toEqual([]), { timeout: 5_000, interval: 20 });
        await other.query('COMMIT');
        await running;
      } finally { await other.query('ROLLBACK'); other.release(); }
      expect(await items(a, 'line_left')).toEqual([]);
    });

    it('a request taken back after it was approved: one item to look for a number rented for it; earlier ones say nothing', async () => {
      const own = await link(a);
      for (const steps of [[], ['checking'], ['checking', 'needs_customer']]) await cancelLineRequest(owner(), await newRequest(a, ...steps));
      expect(await queued()).toEqual([]);
      const approved = await newRequest(a, 'checking', 'approved');
      await cancelLineRequest(owner(), approved);
      const [job] = await queued();
      await handleJob(job, lease); await handleJob(job, lease);
      expect(await items(a, 'line_left')).toEqual([{ source_ref: `${approved}:request_cancelled`, status: 'open', detail: { reason: 'request_cancelled', workspace_id: a.accountId, request_id: approved,
        subaccount_id: own.sub, to_do: expect.stringMatching(/whether a number was rented for it that no line uses/) } }]);
      await resolve(a);
      await check(a);
      expect(await open()).toEqual([]);
      expect(await items(b, 'line_left')).toEqual([]);
    });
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
