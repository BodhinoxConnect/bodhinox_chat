/// <reference types="vite/client" />
// v2.4-g, job email_tools.push on a real PostgreSQL with Mailchimp stood in behind safeFetch: one pending member per lead, consent checked
// again, retries that never duplicate, a refused key marks the connection, the switch, and another workspace's ids finding nothing.
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn(), txCalls: 0, beforeTx: null as null | ((call: number) => Promise<void>) }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));
// Counts the job's worker transactions, so a test can change the connection between the claim and the Mailchimp call.
vi.mock('./connection', async (original) => {
  const real = await original<typeof import('./connection')>();
  return { ...real, emailToolWorkerTx: (async (accountId: string, work: never) => {
    h.txCalls += 1;
    if (h.beforeTx) await h.beforeTx(h.txCalls);
    return (real.emailToolWorkerTx as (a: string, w: never) => Promise<unknown>)(accountId, work);
  }) as typeof real.emailToolWorkerTx };
});

import { disconnectDatabases } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { handleEmailToolPush } from './push';

const KEY = `${'c3'.repeat(16)}-us21`;
const TURN = { attempts: 1, maxAttempts: 6 };
type Reply = { ok: true; status: number; body: string } | { ok: false; error: string };
const reply = (status: number, body: unknown): Reply => ({ ok: true, status, body: JSON.stringify(body) });
const DEF = { version: 1, screens: [{ id: 'ONE', title: 'One', button_label: 'Send', fields: [
  { id: 'name', type: 'short_text', label: 'Name', required: true, save_to: { kind: 'contact_field', field: 'name' } },
  { id: 'email', type: 'email', label: 'Email', required: true },
  { id: 'agree', type: 'opt_in', label: 'Email me', required: false },
] }] };

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const posts = () => h.safeFetch.mock.calls.filter(([, init]) => (init as { method: string }).method === 'POST') as [string, { body: string }][];

describe.skipIf(!fixtureDatabaseUrls())('email_tools.push (v2.4-g, real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let onAdd: () => Reply = () => reply(200, { status: 'pending' });

  const connection = async (t: TenantFixture, over: { list?: string | null; fname?: boolean } = {}) => (await q<{ id: string }>(
    `INSERT INTO email_tool_connections(account_id,provider,credentials_enc,dc,external_account_id,external_label,list_id,list_name,list_has_fname)
     VALUES($1,'mailchimp',$2,'us21','acct21','Shop',$3,'Leads',$4) RETURNING id::text AS id`,
    [t.accountId, encrypt(KEY), over.list === undefined ? 'list1' : over.list, over.fname ?? true]))[0].id;
  const finishedDraft = async (t: TenantFixture, answers: Record<string, unknown>, definition: unknown = DEF) => {
    const [form] = await q<{ id: string }>(`INSERT INTO web_forms(account_id,public_key,name,definition,status,email_tool_email_field,email_tool_consent_field)
      VALUES($1,$2,'Leads',$3::jsonb,'live','email','agree') RETURNING id::text AS id`,
    [t.accountId, randomUUID().replace(/-/g, '').slice(0, 12), JSON.stringify(definition)]);
    const [draft] = await q<{ id: string }>(`INSERT INTO web_form_drafts(account_id,form_id,token_hash,expires_at,answers,status,step)
      VALUES($1,$2,$3,now() + interval '1 day',$4::jsonb,'finished',1) RETURNING id::text AS id`,
    [t.accountId, form.id, createHash('sha256').update(randomUUID()).digest('hex'), JSON.stringify(answers)]);
    return { formId: form.id, draftId: draft.id };
  };
  const flowRun = async (t: TenantFixture, email: string | null) => {
    const [contact] = await q<{ id: string }>(`INSERT INTO contacts(account_id,user_id,name,phone,email) VALUES($1,$2,'Asha',$3,$4) RETURNING id::text AS id`,
      [t.accountId, t.users.owner.userId, `+9199${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`, email]);
    const flowId = randomUUID();
    await q(`INSERT INTO flows(id,account_id,user_id,name,trigger_type,status) VALUES($1,$2,$3,'Leads','keyword','active')`, [flowId, t.accountId, t.users.owner.userId]);
    const [run] = await q<{ id: string }>(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,status,started_at) VALUES($1,$2,$3,$4,'active',now())
      RETURNING id::text AS id`, [t.accountId, flowId, t.users.owner.userId, contact.id]);
    return { runId: run.id, contactId: contact.id };
  };
  const pushes = (t: TenantFixture) => q<{ status: string; code: string | null; source: string }>(
    'SELECT status, code, source FROM email_tool_pushes WHERE account_id=$1 ORDER BY created_at', [t.accountId]);
  const conn = async (t: TenantFixture) => (await q<{ status: string; last_error_code: string | null; last_pushed_at: Date | null }>(
    'SELECT status, last_error_code, last_pushed_at FROM email_tool_connections WHERE account_id=$1', [t.accountId]))[0];

  beforeAll(async () => { pair = await createTenantPair({ label: 'v24gp' }); }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
    process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
    onAdd = () => reply(200, { status: 'pending' });
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(async () => onAdd());
    h.txCalls = 0;
    h.beforeTx = null;
    const accounts = [pair.a.accountId, pair.b.accountId];
    await q('DELETE FROM email_tool_connections WHERE account_id=ANY($1::uuid[])', [accounts]);
    await q('DELETE FROM web_forms WHERE account_id=ANY($1::uuid[])', [accounts]);
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('(a) a web form lead with consent makes one pending create-only POST, and a second job for it sends nothing', async () => {
    await connection(pair.a);
    const { draftId } = await finishedDraft(pair.a, { name: 'Asha', email: 'Asha@Example.com', agree: true });
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: draftId }, TURN)).toBe('done');
    expect(posts()).toHaveLength(1);
    const [url, init] = posts()[0];
    expect(url).toBe('https://us21.api.mailchimp.com/3.0/lists/list1/members?skip_merge_validation=true');
    expect(JSON.parse(init.body)).toEqual({ email_address: 'asha@example.com', status: 'pending', merge_fields: { FNAME: 'Asha' } });
    expect(await pushes(pair.a)).toEqual([{ status: 'done', code: null, source: 'web_form' }]);
    expect((await conn(pair.a)).last_pushed_at).not.toBeNull();
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: draftId }, TURN)).toBeNull();
    expect(posts()).toHaveLength(1);
    expect(await pushes(pair.a)).toHaveLength(1);
  });

  it('(b) consent false or not answered skips no_consent without a call', async () => {
    await connection(pair.a);
    for (const answers of [{ name: 'A', email: 'a@example.com', agree: false }, { name: 'A', email: 'a@example.com' }]) {
      const { draftId } = await finishedDraft(pair.a, answers);
      expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: draftId }, TURN)).toBe('skipped');
    }
    expect(posts()).toHaveLength(0);
    expect((await pushes(pair.a)).map((p) => p.code)).toEqual(['no_consent', 'no_consent']);
  });

  it('(c) an unreachable Mailchimp is retried with the same POST, one row, and the last attempt fails unreachable', async () => {
    await connection(pair.a);
    const { draftId } = await finishedDraft(pair.a, { name: 'A', email: 'a@example.com', agree: true });
    onAdd = () => reply(503, {});
    await expect(handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: draftId }, { attempts: 1, maxAttempts: 6 })).rejects.toThrow();
    await expect(handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: draftId }, { attempts: 2, maxAttempts: 6 })).rejects.toThrow();
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: draftId }, { attempts: 6, maxAttempts: 6 })).toBe('failed');
    expect(posts()).toHaveLength(3);
    expect(new Set(posts().map(([url, init]) => url + init.body)).size).toBe(1);
    expect(await pushes(pair.a)).toEqual([{ status: 'failed', code: 'unreachable', source: 'web_form' }]);
    h.safeFetch.mockClear();
    onAdd = () => ({ ok: false, error: 'timeout' });
    const second = await finishedDraft(pair.a, { name: 'A', email: 'b@example.com', agree: true });
    await expect(handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: second.draftId }, TURN)).rejects.toThrow();
    onAdd = () => reply(200, {});
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: second.draftId }, { attempts: 2, maxAttempts: 6 })).toBe('done');
  });

  it('(d) a refused key marks the connection key_invalid and fails the push; later pushes send nothing', async () => {
    await connection(pair.a);
    const { draftId } = await finishedDraft(pair.a, { name: 'A', email: 'a@example.com', agree: true });
    onAdd = () => reply(401, { title: 'API Key Invalid' });
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: draftId }, TURN)).toBe('failed');
    expect(await conn(pair.a)).toMatchObject({ status: 'key_invalid', last_error_code: 'key_invalid' });
    expect(await pushes(pair.a)).toEqual([{ status: 'failed', code: 'key_invalid', source: 'web_form' }]);
    const next = await finishedDraft(pair.a, { name: 'A', email: 'c@example.com', agree: true });
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: next.draftId }, TURN)).toBe('skipped');
    expect(posts()).toHaveLength(1);
    expect((await pushes(pair.a)).map((p) => [p.status, p.code])).toEqual([['failed', 'key_invalid'], ['skipped', 'key_invalid']]);
  });

  it('(e) a form whose consent field is no longer an opt-in skips form_changed; a refused address skips refused_by_tool', async () => {
    await connection(pair.a);
    const changed = { ...DEF, screens: [{ ...DEF.screens[0], fields: DEF.screens[0].fields.map((f) => (f.id === 'agree' ? { ...f, type: 'short_text' } : f)) }] };
    const { draftId } = await finishedDraft(pair.a, { name: 'A', email: 'a@example.com', agree: true }, changed);
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: draftId }, TURN)).toBe('skipped');
    expect(posts()).toHaveLength(0);
    onAdd = () => reply(400, { title: 'Member In Compliance State' });
    const refused = await finishedDraft(pair.a, { name: 'A', email: 'gone@example.com', agree: true });
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: refused.draftId }, TURN)).toBe('skipped');
    expect((await pushes(pair.a)).map((p) => p.code)).toEqual(['form_changed', 'refused_by_tool']);
  });

  it("(f) a flow lead is the contact's email; none skips no_email", async () => {
    await connection(pair.a, { fname: false });
    const none = await flowRun(pair.a, null);
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'flow', subjectId: none.runId, contactId: none.contactId }, TURN)).toBe('skipped');
    expect(posts()).toHaveLength(0);
    const some = await flowRun(pair.a, 'Lead@Example.com');
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'flow', subjectId: some.runId, contactId: some.contactId }, TURN)).toBe('done');
    expect(JSON.parse(posts()[0][1].body)).toEqual({ email_address: 'lead@example.com', status: 'pending' });
    expect((await pushes(pair.a)).map((p) => [p.source, p.code])).toEqual([['flow', 'no_email'], ['flow', null]]);
  });

  it('(g) switch off: the job sends nothing and writes nothing', async () => {
    await connection(pair.a);
    const { draftId } = await finishedDraft(pair.a, { name: 'A', email: 'a@example.com', agree: true });
    vi.stubEnv('EMAIL_TOOLS_ENABLED', 'false');
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: draftId }, TURN)).toBeNull();
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(await pushes(pair.a)).toEqual([]);
  });

  it('(h) no connection or a malformed payload: nothing is sent and no row is written; no audience records the lead as skipped not_connected', async () => {
    const { draftId } = await finishedDraft(pair.a, { name: 'A', email: 'a@example.com', agree: true });
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: draftId }, TURN)).toBeNull();
    for (const bad of [null, {}, { source: 'web_form', subjectId: 'x' }, { source: 'sms', subjectId: draftId }])
      expect(await handleEmailToolPush(pair.a.accountId, bad, TURN)).toBeNull();
    expect(await pushes(pair.a)).toEqual([]);
    await connection(pair.a, { list: null });
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: draftId }, TURN)).toBe('skipped');
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(await pushes(pair.a)).toEqual([{ status: 'skipped', code: 'not_connected', source: 'web_form' }]);
  });

  it('(i) a key that cannot be decrypted settles the push as failed key_invalid, never left working', async () => {
    const id = await connection(pair.a);
    await q("UPDATE email_tool_connections SET credentials_enc='not-encrypted' WHERE id=$1", [id]);
    const { draftId } = await finishedDraft(pair.a, { name: 'A', email: 'a@example.com', agree: true });
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: draftId }, TURN)).toBe('failed');
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(await pushes(pair.a)).toEqual([{ status: 'failed', code: 'key_invalid', source: 'web_form' }]);
  });

  it("(j) a member Mailchimp already has is done after one POST and is never updated", async () => {
    await connection(pair.a);
    onAdd = () => reply(400, { title: 'Member Exists' });
    const { draftId } = await finishedDraft(pair.a, { name: 'Someone Else', email: 'known@example.com', agree: true });
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: draftId }, TURN)).toBe('done');
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
    expect(h.safeFetch.mock.calls.every(([, init]) => (init as { method: string }).method === 'POST')).toBe(true);
    expect(await pushes(pair.a)).toEqual([{ status: 'done', code: null, source: 'web_form' }]);
  });

  it('(k) each flow step is its own push: a later step of the same run is sent after an earlier step skipped, once per step', async () => {
    await connection(pair.a, { fname: false });
    const { runId, contactId } = await flowRun(pair.a, null);
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'flow', subjectId: runId, contactId, nodeKey: 'first' }, TURN)).toBe('skipped');
    await q('UPDATE contacts SET email=$2 WHERE id=$1', [contactId, 'later@example.com']);
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'flow', subjectId: runId, contactId, nodeKey: 'second' }, TURN)).toBe('done');
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'flow', subjectId: runId, contactId, nodeKey: 'second' }, TURN)).toBeNull();
    expect(posts()).toHaveLength(1);
    expect((await pushes(pair.a)).map((p) => [p.status, p.code])).toEqual([['skipped', 'no_email'], ['done', null]]);
    for (const nodeKey of ['', 'a\nb', 'x'.repeat(101), 7])
      expect(await handleEmailToolPush(pair.a.accountId, { source: 'flow', subjectId: runId, contactId, nodeKey }, TURN)).toBeNull();
    const { draftId } = await finishedDraft(pair.a, { name: 'A', email: 'a@example.com', agree: true });
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: draftId, nodeKey: 'act' }, TURN)).toBeNull();
  });

  it('(l) a disconnect, new key or new audience after the claim stops the push before the Mailchimp call', async () => {
    const id = await connection(pair.a);
    const first = await finishedDraft(pair.a, { name: 'A', email: 'a@example.com', agree: true });
    h.beforeTx = async (call) => { if (call === 2) await q("UPDATE email_tool_connections SET credentials_enc=$2 WHERE id=$1", [id, encrypt(KEY)]); };
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: first.draftId }, TURN)).toBe('skipped');
    expect(await pushes(pair.a)).toEqual([{ status: 'skipped', code: 'not_connected', source: 'web_form' }]);
    h.txCalls = 0;
    const second = await finishedDraft(pair.a, { name: 'A', email: 'b@example.com', agree: true });
    h.beforeTx = async (call) => { if (call === 2) await q("UPDATE email_tool_connections SET list_id='list2' WHERE id=$1", [id]); };
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: second.draftId }, TURN)).toBe('skipped');
    h.txCalls = 0;
    const third = await finishedDraft(pair.a, { name: 'A', email: 'c@example.com', agree: true });
    h.beforeTx = async (call) => { if (call === 2) await q('DELETE FROM email_tool_connections WHERE id=$1', [id]); };
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: third.draftId }, TURN)).toBe('skipped');
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(await pushes(pair.a)).toEqual([]);
  });

  it("a job of A that names B's draft or run finds nothing and sends nothing", async () => {
    await connection(pair.a);
    await connection(pair.b);
    const { draftId } = await finishedDraft(pair.b, { name: 'B', email: 'b@example.com', agree: true });
    const { runId, contactId } = await flowRun(pair.b, 'b@example.com');
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'web_form', subjectId: draftId }, TURN)).toBeNull();
    expect(await handleEmailToolPush(pair.a.accountId, { source: 'flow', subjectId: runId, contactId }, TURN)).toBeNull();
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(await pushes(pair.a)).toEqual([]);
    expect(await pushes(pair.b)).toEqual([]);
  });
});
