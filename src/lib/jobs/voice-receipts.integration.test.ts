// ca1-d: Plivo's reports of ended calls (voice_webhook_receipts) on PostgreSQL with the worker role: the retention steps, and
// erasure, which must reach the reports of this workspace's own lines only, also when a number moved between workspaces.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { runDataRetentionSweep } from './data-retention';

const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await fixtureOwnerPool().query(sql, args)).rows as T[];
const digits = () => String(randomInt(10_000_000, 99_999_999));
const rest = digits(), PHONE = `9190${rest}`;

describe.skipIf(!fixtureDatabaseUrls())('Plivo reports: retention and erasure on PostgreSQL (ca1-d)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  const made: string[] = [];
  const accounts = () => [a.accountId, b.accountId];
  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'voicereceipts' })); }, 60_000);
  afterEach(async () => {
    await q('DELETE FROM voice_webhook_receipts WHERE id=ANY($1::uuid[])', [made.splice(0)]);
    for (const table of ['voice_calls', 'voice_lines']) await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [accounts()]);
  });
  afterAll(async () => {
    if (a) await cleanupTenants(accounts());
    await closeFixture();
    await disconnectDatabases();
  });

  /** A line that was the workspace's from `from` to `to` hours ago (null: still is). */
  const line = async (t: TenantFixture, number: string, from = 100, to: number | null = null) => {
    await q(`INSERT INTO voice_lines(account_id,label,phone_number,created_at,deleted_at)
      VALUES($1,'Line',$2,now()-make_interval(hours=>$3),now()-make_interval(hours=>$4))`, [t.accountId, number, from, to]);
    return number;
  };
  const receipt = async (o: { line?: string; caller?: string | null; hoursAgo?: number; outcome?: string }) => {
    const outcome = o.outcome ?? 'waiting';
    const [{ id }] = await q<{ id: string }>(`INSERT INTO voice_webhook_receipts(source,dedupe_key,call_uuid,direction,line_number,caller_number,initiated_at,ended_at,received_at,outcome,processed_at)
      VALUES('record',$1,$2,'inbound',$3,$4,now()-make_interval(hours=>$5),now()-make_interval(hours=>$5),now()-make_interval(hours=>$5),$6::text,CASE WHEN $6::text<>'waiting' THEN now() END)
      RETURNING id::text`, [randomBytes(32).toString('hex'), randomUUID(), o.line ?? null, o.caller ?? null, o.hoursAgo ?? 0, outcome]);
    made.push(id);
    return id;
  };
  const read = async (id: string) => (await q<{ outcome: string; caller_number: string | null; done: boolean }>(
    'SELECT outcome, caller_number, processed_at IS NOT NULL AS done FROM voice_webhook_receipts WHERE id=$1', [id]))[0];
  const contact = async (t: TenantFixture, phone: string) => (await q<{ id: string }>(
    "INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,(SELECT owner_user_id FROM accounts WHERE id=$1),$2,'Caller') RETURNING id::text", [t.accountId, phone]))[0].id;
  const erase = (t: TenantFixture, contactId: string) => runContactErasure(t.accountId, { contactId }, randomUUID());
  const erased = { outcome: 'erased', caller_number: null, done: true }, waiting = { outcome: 'waiting', caller_number: PHONE, done: false };

  it('finishes a report still open after a day as unseen, without the number, and deletes every one after 30 days', async () => {
    const open = await receipt({ caller: PHONE, hoursAgo: 25 }), hidden = await receipt({ hoursAgo: 25 }), fresh = await receipt({ caller: PHONE, hoursAgo: 23 });
    const settled = await receipt({ outcome: 'matched', hoursAgo: 29 * 24 });
    const old = [await receipt({ outcome: 'matched', hoursAgo: 31 * 24 }), await receipt({ caller: PHONE, hoursAgo: 31 * 24 })];
    await runDataRetentionSweep();
    for (const id of [open, hidden]) expect(await read(id)).toEqual({ outcome: 'unseen', caller_number: null, done: true });
    expect(await read(fresh)).toEqual(waiting);
    expect(await read(settled)).toMatchObject({ outcome: 'matched' });
    for (const id of old) expect(await read(id)).toBeUndefined();
  });

  it('erases the contact from the waiting reports of its own lines, and leaves every other report as it is', async () => {
    const mine = await line(a, `9180${digits()}`), theirs = await line(b, `9181${digits()}`);
    const gone = [await receipt({ line: mine, caller: PHONE }), await receipt({ line: mine, caller: `91090${rest}` })];
    const kept = await receipt({ line: theirs, caller: PHONE }), noLine = await receipt({ line: `9182${digits()}`, caller: PHONE });
    const someone = await receipt({ line: mine, caller: '919812345678' }), done = await receipt({ line: mine, outcome: 'matched' });
    expect(await erase(a, await contact(a, `+${PHONE}`))).toMatchObject({ voiceReports: 2 });
    for (const id of gone) expect(await read(id)).toEqual(erased);
    for (const id of [kept, noLine]) expect(await read(id)).toEqual(waiting);
    expect(await read(someone)).toMatchObject({ outcome: 'waiting', caller_number: '919812345678' });
    expect(await read(done)).toMatchObject({ outcome: 'matched' });
    const [audit] = await q<{ metadata: object }>("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='contact.erased' ORDER BY created_at DESC LIMIT 1", [a.accountId]);
    expect(JSON.stringify(audit.metadata)).not.toContain(rest);
  });

  it('leaves the report of another person abroad whose number differs only by a zero', async () => {
    const mine = await line(a, `9180${digits()}`), theirs = await receipt({ line: mine, caller: `490${rest}12` }), own = await receipt({ line: mine, caller: `49${rest}12` });
    expect(await erase(a, await contact(a, `+49${rest}12`))).toMatchObject({ voiceReports: 1 });
    expect(await read(theirs)).toMatchObject({ outcome: 'waiting', caller_number: `490${rest}12` });
    expect(await read(own)).toEqual(erased);
  });

  it('goes by who had the line at the time of the call when a number moved from A to B', async () => {
    const number = await line(a, `9180${digits()}`, 100, 10);
    await line(b, number, 5);
    const before = await receipt({ line: number, caller: PHONE, hoursAgo: 12 }), after = await receipt({ line: number, caller: PHONE, hoursAgo: 1 });
    expect(await erase(a, await contact(a, PHONE))).toMatchObject({ voiceReports: 1 });
    expect(await read(before)).toEqual(erased);
    expect(await read(after)).toEqual(waiting);
    expect(await erase(b, await contact(b, PHONE))).toMatchObject({ voiceReports: 1 });
    expect(await read(after)).toEqual(erased);
  });

  it('meets a report that is being settled without a deadlock: both take the call first, then the report', async () => {
    const mine = await line(a, `9180${digits()}`), id = await receipt({ line: mine, caller: PHONE }), person = await contact(a, PHONE);
    const [{ id: callId }] = await q<{ id: string }>(`INSERT INTO voice_calls(account_id,channel,direction,status,remote_phone,livekit_call_id,max_call_seconds,answered_at,ended_at)
      VALUES($1,'pstn','inbound','completed',$2,$3,300,now(),now()) RETURNING id::text`, [a.accountId, PHONE, randomUUID()]);
    let erasure: Promise<unknown> | undefined;
    await withTenant({ accountId: a.accountId, role: 'owner' }, async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM voice_calls WHERE id=${callId}::uuid FOR UPDATE`;
      erasure = erase(a, person);
      // Time for the erasure to reach the call and wait there. It must not hold the report yet.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await tx.$executeRaw`UPDATE voice_webhook_receipts SET outcome='matched', call_id=${callId}::uuid, processed_at=now(), caller_number=NULL WHERE id=${id}::uuid`;
    }, getWorkerPrisma());
    expect(await erasure).toMatchObject({ voiceCalls: 1, voiceReports: 0 });
    expect(await read(id)).toMatchObject({ outcome: 'matched', caller_number: null });
  });
});
