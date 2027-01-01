// v2.4-f on PostgreSQL: web form drafts, tenancy, abuse limits and the retention sweep.
//   - Anonymous: save step 1, resume by token with the same step and answers; no skipping ahead; finished = 409; expired = 410;
//     a token of form A never opens form B; anonymous answers never create or update a contact.
//   - Personal ref: opens the contact's one open draft (also when opened twice at once); finishing queues one web_forms.save_to
//     job in the same transaction and its handler applies save_to (a re-run changes nothing); a finished linked draft is 409;
//     a ref the server does not accept opens an anonymous draft whose token then saves.
//   - Only a live form of an active workspace resolves; members of B never see A's rows; the app role never writes drafts;
//     composite keys refuse a draft across workspaces; per-IP and per-form limits; the 64 KB answers cap; expired open drafts swept.
//   - A personal link fills empty contact fields only; a different answer is flagged for staff (ids only) and never told to the visitor.
//   - Finished answers with no contact are swept after the workspace's own setting, with the switch off too; ones with a contact stay.
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { POST as draftRoute } from '@/app/api/public/forms/[key]/draft/route';
import { POST as stepRoute } from '@/app/api/public/forms/[key]/step/route';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import * as notify from '@/lib/inbox/notify';
import { mergeContacts } from '@/lib/contacts/merge';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import type { FormDefinition } from '@/lib/whatsapp/forms/types';
import {
  handleWebFormSaveToJob, inPublicFormTenant, loadLiveForm, openDraft, PublicFormError, resolveLiveForm, saveStep, type DraftCredential, type LiveForm,
} from './drafts';
import { WEB_FORM_LIMITS } from './config';
import { signFormRef } from './ref';
import { getWebFormSettings, listWebFormDrafts, updateWebFormSettings, WebFormError } from './service';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
const ORIGIN = new URL(process.env.APP_URL).origin;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
let db: pg.Client;
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const key = () => randomBytes(9).toString('hex').replace(/[^a-z0-9]/g, 'a').slice(0, 12);

const DEF: FormDefinition = {
  version: 1,
  screens: [
    { id: 'ONE', title: 'One', button_label: 'Next', fields: [{ id: 'name', type: 'short_text', label: 'Name', required: true }] },
    { id: 'TWO', title: 'Two', button_label: 'Send', fields: [
      { id: 'email', type: 'email', label: 'Email', required: true, save_to: { kind: 'contact_field', field: 'email' } },
    ] },
  ],
};

async function form(accountId: string, status = 'live', definition: FormDefinition = DEF) {
  const publicKey = key();
  const [{ id }] = await q<{ id: string }>(`INSERT INTO web_forms(account_id,public_key,name,definition,status)
    VALUES($1,$2,'Signup',$3::jsonb,$4) RETURNING id::text AS id`, [accountId, publicKey, JSON.stringify(definition), status]);
  return { id, publicKey };
}
async function contact(accountId: string, owner: string) {
  const [{ id }] = await q<{ id: string }>(`INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha',$3) RETURNING id::text AS id`,
    [accountId, owner, `+1415${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`]);
  const [conv] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id::text AS id`,
    [accountId, owner, id]);
  return { contactId: id, conversationId: conv.id };
}
const live = async (publicKey: string): Promise<LiveForm> => {
  const ref = await resolveLiveForm(publicKey);
  if (!ref) throw new Error('not live');
  return (await inPublicFormTenant(ref.accountId, (tx) => loadLiveForm(tx, ref)))!;
};
const open = (f: LiveForm, credential: DraftCredential) => inPublicFormTenant(f.accountId, (tx) => openDraft(tx, f, credential));
const save = (f: LiveForm, credential: DraftCredential, screen: number, answers: unknown, finish = false) =>
  inPublicFormTenant(f.accountId, (tx) => saveStep(tx, f, credential, screen, answers, finish));
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => e instanceof PublicFormError ? `${e.status}:${e.code}` : e instanceof PlanLimitError ? 'suspended' : String(e));
const draftsOf = (formId: string) => q<{ contact_id: string | null; status: string; step: number; answers: Record<string, unknown>; reminder_status: string | null }>(
  'SELECT contact_id::text AS contact_id, status, step, answers, reminder_status FROM web_form_drafts WHERE form_id=$1 ORDER BY created_at', [formId]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('web form drafts on PostgreSQL (v2.4-f)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    vi.stubEnv('WEB_FORMS_ENABLED', 'true');
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q<{ name: string }>('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Forms', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, ownerB]]);
    for (const [id, owner] of [[A, ownerA], [B, ownerB]]) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Forms',$2)", [id, owner]);
      await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [id]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, owner]);
    }
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('saves step 1 of an anonymous draft and resumes it by token; no skipping ahead; finished is 409; never touches contacts', async () => {
    const { id, publicKey } = await form(A);
    const f = await live(publicKey);
    const contactsBefore = await q<{ n: number }>('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1', [A]);
    const opened = await open(f, {});
    expect(opened).toMatchObject({ step: 0, answers: {}, created: true });
    const token = opened!.token!;
    expect(token).toBeTruthy();
    expect(await code(save(f, { token }, 1, { email: 'a@b.co' }))).toBe('400:invalid');
    expect(await save(f, { token }, 0, { name: ' Asha ', stray: 'x' })).toEqual({ step: 1, finished: false });
    expect(await open(f, { token })).toMatchObject({ step: 1, answers: { name: 'Asha' }, created: false });
    expect(await code(save(f, { token }, 1, { email: 'nope' }, true))).toBe('400:invalid');
    expect(await save(f, { token }, 1, { email: 'asha@example.com' }, true)).toEqual({ step: 2, finished: true });
    expect(await code(save(f, { token }, 1, { email: 'asha@example.com' }, true))).toBe('409:finished');
    expect(await open(f, { token })).toBeNull();
    expect(await draftsOf(id)).toEqual([{ contact_id: null, status: 'finished', step: 2, answers: { name: 'Asha', email: 'asha@example.com' }, reminder_status: null }]);
    expect(await q('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1', [A])).toEqual(contactsBefore);
    expect(await q("SELECT count(*)::int AS n FROM contacts WHERE account_id=$1 AND (email='asha@example.com' OR opted_in_at IS NOT NULL)", [A]))
      .toEqual([{ n: 0 }]);
  });

  it('tells the owners once, with the finish, and records no event', async () => {
    const { id, publicKey } = await form(A);
    const f = await live(publicKey);
    const who = await contact(A, ownerA);
    const ref = signFormRef({ formId: id, ...who });
    await open(f, { ref });
    await save(f, { ref }, 0, { name: 'Asha' });
    await save(f, { ref }, 1, { email: 'asha.event@example.com' }, true);
    await code(save(f, { ref }, 1, { email: 'asha.event@example.com' }, true));
    const [{ id: draftId }] = await q<{ id: string }>('SELECT id::text AS id FROM web_form_drafts WHERE form_id=$1', [id]);
    // No event: automations and webhooks for WhatsApp forms must not start because of a web form.
    expect(await q('SELECT count(*)::int AS n FROM domain_events WHERE account_id=$1 AND subject_id=$2', [A, draftId])).toEqual([{ n: 0 }]);
    expect(await q('SELECT account_id::text AS account_id, user_id::text AS user_id, type, link FROM notifications WHERE dedupe_key=$1', [`web-form:${draftId}`]))
      .toEqual([{ account_id: A, user_id: ownerA, type: 'automation_notice', link: `/forms/web/${id}?tab=responses` }]);
  });

  it.each(['true', ''])('keeps the submission and its save_to job when the alert fails in the database (backlog 186, FORM_ALERTS_ENABLED=%j)', async (enabled) => {
    vi.stubEnv('FORM_ALERTS_ENABLED', enabled);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A failing statement, not only an exception: it aborts the transaction unless a savepoint is rolled back.
    const failing = vi.spyOn(notify, 'createNotification').mockImplementation(async (tx) => { await tx.$queryRaw`SELECT 1/0`; throw new Error('not reached'); });
    try {
      const { id, publicKey } = await form(A);
      const f = await live(publicKey);
      const ref = signFormRef({ formId: id, ...await contact(A, ownerA) });
      await open(f, { ref });
      await save(f, { ref }, 0, { name: 'Asha' });
      expect(await save(f, { ref }, 1, { email: 'asha.alert@example.com' }, true)).toEqual({ step: 2, finished: true });
      expect(failing).toHaveBeenCalledTimes(1);
      expect(await draftsOf(id)).toMatchObject([{ status: 'finished', answers: { name: 'Asha', email: 'asha.alert@example.com' } }]);
      const [{ id: draftId }] = await q<{ id: string }>('SELECT id::text AS id FROM web_form_drafts WHERE form_id=$1', [id]);
      expect(await q("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND payload->>'draftId'=$2", [A, draftId])).toEqual([{ n: 1 }]);
      expect(await q('SELECT count(*)::int AS n FROM notifications WHERE dedupe_key=$1', [`web-form:${draftId}`])).toEqual([{ n: 0 }]);
      expect(log).toHaveBeenCalledWith('[forms] alert not stored', { accountId: A, category: expect.any(String) });
    } finally {
      failing.mockRestore();
      log.mockRestore();
      vi.stubEnv('FORM_ALERTS_ENABLED', '');
    }
  });

  it('answers 410 for an expired draft and never opens a draft of another form by its token', async () => {
    const one = await live((await form(A)).publicKey);
    const two = await live((await form(A)).publicKey);
    const token = (await open(one, {}))!.token!;
    expect(await open(two, { token })).toBeNull();
    expect(await code(save(two, { token }, 0, { name: 'x' }))).toBe('410:draft_gone');
    await q("UPDATE web_form_drafts SET expires_at = now() - interval '1 minute' WHERE form_id=$1", [one.formId]);
    expect(await open(one, { token })).toBeNull();
    expect(await code(save(one, { token }, 0, { name: 'x' }))).toBe('410:draft_gone');
  });

  it('opens one draft for a personal ref, also when opened twice at once, and applies save_to on finish', async () => {
    const { id, publicKey } = await form(A);
    const f = await live(publicKey);
    const who = await contact(A, ownerA);
    const ref = signFormRef({ formId: id, ...who });
    const [x, y] = await Promise.all([open(f, { ref }), open(f, { ref })]);
    expect([x!.created, y!.created].sort()).toEqual([false, true]);
    expect(x!.token).toBeUndefined();
    expect(await draftsOf(id)).toHaveLength(1);
    await save(f, { ref }, 0, { name: 'Asha' });
    expect(await save(f, { ref }, 1, { email: 'asha.ref@example.com' }, true)).toEqual({ step: 2, finished: true });
    const [{ id: draftId }] = await q<{ id: string }>('SELECT id::text AS id FROM web_form_drafts WHERE form_id=$1', [id]);
    // The contact write is a job committed with the finish, not a call after the 200.
    expect(await q('SELECT dedupe_key FROM jobs WHERE type=$1 AND payload->>$2=$3', ['web_forms.save_to', 'draftId', draftId]))
      .toEqual([{ dedupe_key: `web_form_save_to:${draftId}` }]);
    expect(await q('SELECT email FROM contacts WHERE id=$1', [who.contactId])).toEqual([{ email: null }]);
    expect(await handleWebFormSaveToJob(A, { draftId })).toBe('applied');
    expect(await q('SELECT email FROM contacts WHERE id=$1', [who.contactId])).toEqual([{ email: 'asha.ref@example.com' }]);
    // A retry of the job is safe: the same value, no error.
    expect(await handleWebFormSaveToJob(A, { draftId })).toBe('applied');
    expect(await q('SELECT email FROM contacts WHERE id=$1', [who.contactId])).toEqual([{ email: 'asha.ref@example.com' }]);
    // A save on the finished linked draft is 409 (not 410, which would make the page open a fresh draft).
    expect(await code(save(f, { ref }, 1, { email: 'asha.ref@example.com' }, true))).toBe('409:finished');
    // Opening the link again after finishing starts a fresh draft, with no second save_to job.
    expect(await open(f, { ref })).toMatchObject({ linked: true, created: true, step: 0 });
    expect(await q("SELECT count(*)::int AS n FROM jobs WHERE type='web_forms.save_to' AND payload->>'draftId'=$1", [draftId])).toEqual([{ n: 1 }]);
  });

  it('a personal link never replaces a value the contact has: the answer is kept and flagged for staff only', async () => {
    const def: FormDefinition = { version: 1, screens: [{ id: 'ONE', title: 'One', button_label: 'Send', fields: [
      { id: 'mail', type: 'email', label: 'Email', required: true, save_to: { kind: 'contact_field', field: 'email' } },
      { id: 'firm', type: 'short_text', label: 'Company', save_to: { kind: 'contact_field', field: 'company' } },
      { id: 'tel', type: 'phone', label: 'Phone' },
    ] }] };
    const { id, publicKey } = await form(A, 'live', def);
    const eventsOf = (contactId: string) => q<{ n: number }>(
      "SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND type='automation.trigger' AND payload->>'contactId'=$2", [A, contactId]);
    const finish = async (who: { contactId: string; conversationId: string }, answers: Record<string, unknown>) => {
      const ref = signFormRef({ formId: id, ...who });
      await open(await live(publicKey), { ref });
      const res = await stepRoute(new Request(`${ORIGIN}/api/public/forms/${publicKey}/step`, {
        method: 'POST', body: JSON.stringify({ ref, screen: 0, answers, finish: true }),
        headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.77' },
      }), { params: Promise.resolve({ key: publicKey }) });
      const [{ id: draftId }] = await q<{ id: string }>('SELECT id::text AS id FROM web_form_drafts WHERE form_id=$1 AND contact_id=$2', [id, who.contactId]);
      const before = await eventsOf(who.contactId);
      expect(await handleWebFormSaveToJob(A, { draftId })).toBe('applied');
      const once = await q('SELECT name, email, company, phone FROM contacts WHERE id=$1', [who.contactId]);
      expect(await handleWebFormSaveToJob(A, { draftId })).toBe('applied');
      expect(await q('SELECT name, email, company, phone FROM contacts WHERE id=$1', [who.contactId])).toEqual(once);
      const [draft] = await q<{ answers: Record<string, unknown>; conflict_fields: string[] }>('SELECT answers, conflict_fields FROM web_form_drafts WHERE id=$1', [draftId]);
      return { response: [res.status, await res.json()], contact: once[0], draft, eventsAdded: (await eventsOf(who.contactId))[0].n - before[0].n, draftId };
    };

    // An automation listens to the email field, so a real change queues a job for it.
    await q(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active)
      VALUES($1,$2,'Email changed','field_changed','{"field":"email"}'::jsonb,true)`, [A, ownerA]);
    const full = await contact(A, ownerA), empty = await contact(A, ownerA);
    await q("UPDATE contacts SET email='old@x.test', company='Acme' WHERE id=$1", [full.contactId]);
    const [{ phone: fullPhone }] = await q<{ phone: string }>('SELECT phone FROM contacts WHERE id=$1', [full.contactId]);
    const [{ phone: emptyPhone }] = await q<{ phone: string }>('SELECT phone FROM contacts WHERE id=$1', [empty.contactId]);

    const refused = await finish(full, { mail: 'new@x.test', firm: 'Acme', tel: '+919800000001' });
    expect(refused.contact).toMatchObject({ email: 'old@x.test', company: 'Acme', phone: fullPhone });
    expect(refused.draft.answers).toMatchObject({ mail: 'new@x.test', firm: 'Acme' });
    expect(refused.draft.conflict_fields).toEqual(['mail', 'tel']);
    expect(refused.eventsAdded).toBe(0);

    // The contact's own number typed without its country code is not a difference.
    const filled = await finish(empty, { mail: 'new@x.test', firm: 'Acme', tel: emptyPhone.replace('+1', '') });
    expect(filled.contact).toMatchObject({ email: 'new@x.test', company: 'Acme', phone: emptyPhone });
    expect(filled.draft.conflict_fields).toEqual([]);
    expect(filled.eventsAdded).toBe(1);
    // The visitor cannot tell the two apart.
    expect(refused.response).toEqual([200, { step: 1, finished: true }]);
    expect(filled.response).toEqual(refused.response);

    // Staff of A read the flags (the app role's own column grant); B gets nothing.
    const seen = await listWebFormDrafts({ accountId: A, userId: ownerA, role: 'viewer' }, id);
    expect(seen!.drafts.find((d) => d.id === refused.draftId)?.conflict_fields).toEqual(['mail', 'tel']);
    expect(await listWebFormDrafts({ accountId: B, userId: ownerB, role: 'owner' }, id)).toBeNull();
  });

  it('tells only that workspace about an anonymous finish, and records no event', async () => {
    const { publicKey } = await form(A);
    const f = await live(publicKey);
    const token = (await open(f, {}))!.token!;
    await save(f, { token }, 0, { name: 'Asha' });
    await save(f, { token }, 1, { email: 'asha.anon@example.com' }, true);
    const [{ id: draftId }] = await q<{ id: string }>('SELECT id::text AS id FROM web_form_drafts WHERE form_id=$1', [f.formId]);
    // No event: automations and webhooks for WhatsApp forms must not start because of a web form.
    expect(await q('SELECT count(*)::int AS n FROM domain_events WHERE account_id=$1 AND subject_id=$2', [A, draftId])).toEqual([{ n: 0 }]);
    expect(await q('SELECT account_id::text AS account_id, user_id::text AS user_id FROM notifications WHERE dedupe_key=$1', [`web-form:${draftId}`]))
      .toEqual([{ account_id: A, user_id: ownerA }]);
  });

  it('opens an anonymous draft for a ref it does not accept, and that token saves', async () => {
    const { id, publicKey } = await form(A);
    const f = await live(publicKey);
    const who = await contact(A, ownerA);
    const stale = signFormRef({ formId: id, ...who }, new Date(Date.now() - 15 * 86_400_000));
    const opened = await open(f, { ref: stale });
    expect(opened).toMatchObject({ linked: false, created: true });
    expect(opened!.token).toBeTruthy();
    expect(await save(f, { token: opened!.token }, 0, { name: 'Asha' })).toEqual({ step: 1, finished: false });
    expect(await code(save(f, { ref: stale }, 0, { name: 'Asha' }))).toBe('410:draft_gone');
    expect(await draftsOf(id)).toMatchObject([{ contact_id: null, step: 1 }]);
  });

  it('resolves only a live form of an active workspace', async () => {
    expect(await resolveLiveForm((await form(A, 'draft')).publicKey)).toBeNull();
    expect(await resolveLiveForm((await form(A, 'closed')).publicKey)).toBeNull();
    expect(await resolveLiveForm('not-a-key')).toBeNull();
    const { publicKey } = await form(B);
    const ref = await resolveLiveForm(publicKey);
    expect(ref?.accountId).toBe(B);
    await q("UPDATE account_subscriptions SET status='suspended' WHERE account_id=$1", [B]);
    try {
      expect(await code(inPublicFormTenant(B, (tx) => loadLiveForm(tx, ref!)))).toBe('suspended');
      const res = await draftRoute(new Request(`${ORIGIN}/api/public/forms/${publicKey}/draft`, {
        method: 'POST', body: '{}', headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
      }), { params: Promise.resolve({ key: publicKey }) });
      expect(res.status).toBe(404);
    } finally {
      await q("UPDATE account_subscriptions SET status='active' WHERE account_id=$1", [B]);
    }
  });

  it('keeps workspaces apart: members, refs, the app role and composite keys', async () => {
    const formA = await form(A);
    const fA = await live(formA.publicKey);
    await open(fA, {});
    const bMember = { accountId: B, userId: ownerB, role: 'owner' as const };
    const aMember = { accountId: A, userId: ownerA, role: 'admin' as const };
    const seen = await withTenant(bMember, async (tx) => ({
      forms: await tx.$queryRaw<unknown[]>`SELECT id FROM web_forms WHERE id=${formA.id}::uuid`,
      drafts: await tx.$queryRaw<unknown[]>`SELECT id FROM web_form_drafts WHERE form_id=${formA.id}::uuid`,
    }), getPrisma());
    expect(seen).toEqual({ forms: [], drafts: [] });
    // A ref naming a workspace B contact for workspace A's form links nothing (the draft is anonymous).
    const other = await contact(B, ownerB);
    const opened = await open(fA, { ref: signFormRef({ formId: formA.id, ...other }) });
    expect(opened?.token).toBeTruthy();
    expect((await draftsOf(formA.id)).every((d) => d.contact_id === null)).toBe(true);
    // The app role cannot write drafts, even as an admin of the workspace.
    expect(await code(withTenant(aMember, (tx) => tx.$executeRaw`INSERT INTO web_form_drafts(account_id,form_id,token_hash,expires_at)
      VALUES(${A}::uuid,${formA.id}::uuid,${'0'.repeat(64)},now())`, getPrisma()))).toMatch(/permission denied/);
    expect(await code(withTenant(aMember, (tx) => tx.$executeRaw`UPDATE web_form_drafts SET step=3 WHERE form_id=${formA.id}::uuid`, getPrisma())))
      .toMatch(/permission denied/);
    expect(await withTenant(aMember, (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM web_form_drafts WHERE form_id=${formA.id}::uuid`, getPrisma()))
      .toHaveLength(2);
    await expect(q(`INSERT INTO web_form_drafts(account_id,form_id,token_hash,expires_at) VALUES($1,$2,$3,now())`,
      [B, formA.id, 'f'.repeat(64)])).rejects.toThrow(/foreign key/);
    await expect(q(`INSERT INTO web_form_drafts(account_id,form_id,contact_id,expires_at) VALUES($1,$2,$3,now())`,
      [A, formA.id, other.contactId])).rejects.toThrow(/foreign key/);
    expect(await q("SELECT relname, relforcerowsecurity FROM pg_class WHERE relname IN ('web_forms','web_form_drafts') ORDER BY 1")).toEqual([
      { relname: 'web_form_drafts', relforcerowsecurity: true }, { relname: 'web_forms', relforcerowsecurity: true },
    ]);
  });

  it('limits new anonymous drafts per IP and per form per day, and caps stored answers at 64 KB', async () => {
    const { publicKey } = await form(A);
    const ip = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
    const statuses: number[] = [];
    for (let i = 0; i < 31; i += 1) {
      const res = await draftRoute(new Request(`${ORIGIN}/api/public/forms/${publicKey}/draft`, {
        method: 'POST', body: '{}', headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': ip },
      }), { params: Promise.resolve({ key: publicKey }) });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 30).every((s) => s === 201)).toBe(true);
    expect(statuses[30]).toBe(429);

    // Per form, over all addresses: the 4th save-type call of a form allowed 3 is refused; another form still opens.
    const original = WEB_FORM_LIMITS.formWrite;
    Object.assign(WEB_FORM_LIMITS, { formWrite: { limit: 3, windowMs: 60_000 } });
    try {
      const busy = await form(A), quiet = await form(A);
      const post = (k: string, n: number) => draftRoute(new Request(`${ORIGIN}/api/public/forms/${k}/draft`, {
        method: 'POST', body: '{}', headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': `2001:db8:${Math.floor(Math.random() * 65_535).toString(16)}:${n}::1` },
      }), { params: Promise.resolve({ key: k }) });
      const answers = [];
      for (let n = 1; n <= 4; n += 1) answers.push(await post(busy.publicKey, n));
      expect(answers.map((r) => r.status)).toEqual([201, 201, 201, 429]);
      expect(await answers[3].json()).toEqual({ code: 'too_many' });
      expect((await post(quiet.publicKey, 5)).status).toBe(201);
      // An unknown key adds one counter only (its address), none for a form.
      const counters = async () => (await q<{ n: number }>('SELECT count(*)::int AS n FROM auth_rate_limits'))[0].n;
      const before = await counters();
      expect((await post(key(), 6)).status).toBe(404);
      expect(await counters()).toBe(before + 1);
    } finally {
      Object.assign(WEB_FORM_LIMITS, { formWrite: original });
    }

    const capped = await form(A);
    await q(`INSERT INTO web_form_drafts(account_id,form_id,token_hash,expires_at)
      SELECT $1::uuid, $2::uuid, encode(sha256(($3 || g::text)::bytea),'hex'), now() + interval '1 day' FROM generate_series(1,2000) g`,
      [A, capped.id, capped.id]);
    expect(await code(open(await live(capped.publicKey), {}))).toBe('429:too_many');
    // A signed personal link is not held by the anonymous daily cap (its signature and one draft per contact bound it).
    const who = await contact(A, ownerA);
    expect(await code(open(await live(capped.publicKey), { ref: signFormRef({ formId: capped.id, ...who }) }))).toBe('ok');

    const fields = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, type: 'long_text' as const, label: `T${i}` }));
    const wide = await form(A, 'live', { version: 1, screens: [
      { id: 'ONE', title: 'One', button_label: 'Next', fields }, { id: 'TWO', title: 'Two', button_label: 'Send', fields: fields.map((f) => ({ ...f, id: `u${f.id}` })) },
    ] });
    const fw = await live(wide.publicKey);
    const token = (await open(fw, {}))!.token!;
    const full = (prefix: string) => Object.fromEntries(fields.map((f) => [`${prefix}${f.id}`, 'x'.repeat(4000)]));
    await save(fw, { token }, 0, full(''));
    expect(await code(save(fw, { token }, 1, full('u')))).toBe('413:too_large');
    await expect(q(`UPDATE web_form_drafts SET answers=$2::jsonb WHERE form_id=$1`, [wide.id, JSON.stringify({ a: 'x'.repeat(70_000) })]))
      .rejects.toThrow(/check constraint/);
  });

  it('sweeps expired open drafts per workspace and keeps finished and unexpired ones', async () => {
    const fa = await form(A), fb = await form(B);
    for (const f of [fa, fb]) {
      await q(`INSERT INTO web_form_drafts(account_id,form_id,token_hash,status,finished_at,expires_at) VALUES
        ((SELECT account_id FROM web_forms WHERE id=$1), $1, $2, 'open', NULL, now() - interval '1 hour'),
        ((SELECT account_id FROM web_forms WHERE id=$1), $1, $3, 'finished', now() - interval '9 days', now() - interval '1 hour'),
        ((SELECT account_id FROM web_forms WHERE id=$1), $1, $4, 'open', NULL, now() + interval '1 day')`,
      [f.id, randomBytes(32).toString('hex'), randomBytes(32).toString('hex'), randomBytes(32).toString('hex')]);
    }
    const result = await runDataRetentionSweep();
    expect(result.webFormDrafts).toBeGreaterThanOrEqual(2);
    for (const f of [fa, fb]) {
      expect((await draftsOf(f.id)).map((d) => d.status).sort()).toEqual(['finished', 'open']);
    }
  });

  it('sweeps finished answers with no contact after the workspace setting, with the switch off too, and never ones with a contact', async () => {
    const fa = await form(A), fb = await form(B);
    const add = (accountId: string, formId: string, days: number, who?: { contactId: string }) =>
      q(`INSERT INTO web_form_drafts(account_id,form_id,contact_id,token_hash,status,step,finished_at,expires_at)
        VALUES($1,$2,$3,$4,'finished',$5,now() - make_interval(days => $6),now())`,
      [accountId, formId, who?.contactId ?? null, who ? null : randomBytes(32).toString('hex'), days % 10, days]);
    const left = async (formId: string) => (await q<{ days: number }>(
      "SELECT round(extract(epoch FROM now() - finished_at) / 86400)::int AS days FROM web_form_drafts WHERE form_id=$1 ORDER BY 1", [formId])).map((r) => r.days);
    vi.stubEnv('WEB_FORMS_ENABLED', '');
    try {
      const who = await contact(A, ownerA);
      for (const days of [31, 179, 181]) { await add(A, fa.id, days); await add(B, fb.id, days); }
      await add(A, fa.id, 400, who);
      await runDataRetentionSweep();
      expect(await left(fa.id)).toEqual([31, 179, 400]);
      expect(await left(fb.id)).toEqual([31, 179]);
      await q('UPDATE accounts SET web_form_answer_retention_days=30 WHERE id=$1', [A]);
      await add(A, fa.id, 29);
      await runDataRetentionSweep();
      expect(await left(fa.id)).toEqual([29, 400]);
      expect(await left(fb.id)).toEqual([31, 179]);
    } finally {
      await q('UPDATE accounts SET web_form_answer_retention_days=180 WHERE id=$1', [A]);
      vi.stubEnv('WEB_FORMS_ENABLED', 'true');
    }
  });

  it('the retention setting: admins of the workspace only, 30 to 730 whole days, audited without the value', async () => {
    const admin = { accountId: A, userId: ownerA, role: 'admin' as const };
    const daysOf = async (id: string) => (await q<{ d: number }>('SELECT web_form_answer_retention_days AS d FROM accounts WHERE id=$1', [id]))[0].d;
    expect(await getWebFormSettings({ ...admin, role: 'viewer' })).toEqual({ answer_retention_days: 180 });
    expect(await updateWebFormSettings(admin, { answer_retention_days: 90 })).toEqual({ answer_retention_days: 90 });
    expect([await daysOf(A), await daysOf(B)]).toEqual([90, 180]);
    const audit = () => q("SELECT user_id::text AS user_id, resource_id, metadata FROM audit_logs WHERE account_id=$1 AND action='settings.web_forms'", [A]);
    expect(await audit()).toEqual([{ user_id: ownerA, resource_id: A, metadata: { retention_changed: true } }]);
    for (const role of ['agent', 'viewer'] as const) {
      await expect(updateWebFormSettings({ ...admin, role }, { answer_retention_days: 60 })).rejects.toThrow();
    }
    for (const bad of [29, 731, 30.5, '60', null, undefined]) {
      const refused = await updateWebFormSettings(admin, { answer_retention_days: bad }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(WebFormError);
      expect(refused).toMatchObject({ code: 'invalid_retention', status: 400 });
    }
    expect(await daysOf(A)).toBe(90);
    expect(await audit()).toHaveLength(1);
    await expect(q('UPDATE accounts SET web_form_answer_retention_days=29 WHERE id=$1', [A])).rejects.toThrow(/accounts_web_form_answer_retention_check/);
    await q('UPDATE accounts SET web_form_answer_retention_days=180 WHERE id=$1', [A]);
  });

  it('keeps an expired linked draft that had its reminder (answers cleared), so no second reminder is queued', async () => {
    vi.stubEnv('WEB_FORMS_ENABLED', 'true');
    const { id } = await form(A);
    await q("UPDATE web_forms SET reminder_enabled=true, reminder_text='Please finish' WHERE id=$1", [id]);
    const who = await contact(A, ownerA);
    await q(`INSERT INTO web_form_drafts(account_id,form_id,contact_id,conversation_id,answers,step,expires_at,reminder_status)
      VALUES($1,$2,$3,$4,'{"name":"Asha"}'::jsonb,1,now() - interval '1 hour','sent')`, [A, id, who.contactId, who.conversationId]);
    await runDataRetentionSweep();
    expect((await draftsOf(id)).map((d) => [d.status, d.step, d.answers, d.reminder_status])).toEqual([['open', 0, {}, 'sent']]);
    await open(await live((await q<{ public_key: string }>('SELECT public_key FROM web_forms WHERE id=$1', [id]))[0].public_key),
      { ref: signFormRef({ formId: id, ...who }) });
    expect(await q("SELECT count(*)::int AS n FROM jobs WHERE type='web_forms.reminder' AND payload->>'draftId' IN (SELECT id::text FROM web_form_drafts WHERE form_id=$1)", [id]))
      .toEqual([{ n: 0 }]);
  });

  it('saves to the contact\'s open draft when a newer finished one exists (moved by a contact merge)', async () => {
    const { id, publicKey } = await form(A);
    const f = await live(publicKey);
    const who = await contact(A, ownerA);
    const ref = signFormRef({ formId: id, ...who });
    await open(f, { ref });
    await q(`INSERT INTO web_form_drafts(account_id,form_id,contact_id,conversation_id,status,finished_at,expires_at,created_at)
      VALUES($1,$2,$3,$4,'finished',now(),now() + interval '1 day',now() + interval '1 minute')`, [A, id, who.contactId, who.conversationId]);
    expect(await code(save(f, { ref }, 0, { name: 'Asha' }))).toBe('ok');
    expect((await draftsOf(id)).find((d) => d.status === 'open')?.answers).toEqual({ name: 'Asha' });
  });

  it('merging two contacts with an open draft on the same form keeps the kept contact\'s draft and moves the only one', async () => {
    const { id, publicKey } = await form(A);
    const other = await form(A);
    const f = await live(publicKey), g = await live(other.publicKey);
    const keep = await contact(A, ownerA), gone = await contact(A, ownerA);
    await q("UPDATE contacts SET phone='' WHERE id=$1", [gone.contactId]); // one number per contact: the merged one has none
    for (const [lf, formId, who, name] of [[f, id, keep, 'Kept'], [f, id, gone, 'Gone'], [g, other.id, gone, 'Only']] as const) {
      const ref = signFormRef({ formId, ...who });
      await open(lf, { ref });
      await save(lf, { ref }, 0, { name });
    }
    await mergeContacts({ accountId: A, userId: ownerA, role: 'owner' }, keep.contactId, gone.contactId);
    expect((await draftsOf(id)).map((d) => [d.contact_id, d.answers])).toEqual([[keep.contactId, { name: 'Kept' }]]);
    expect((await draftsOf(other.id)).map((d) => [d.contact_id, d.answers])).toEqual([[keep.contactId, { name: 'Only' }]]);
  });

  describe('Mailchimp push (v2.4-g)', () => {
    const MC_DEF: FormDefinition = { version: 1, screens: [
      { id: 'ONE', title: 'One', button_label: 'Next', fields: [{ id: 'name', type: 'short_text', label: 'Name', required: true }] },
      { id: 'TWO', title: 'Two', button_label: 'Send', fields: [
        { id: 'email', type: 'email', label: 'Email', required: true }, { id: 'agree', type: 'opt_in', label: 'Email me', required: false },
      ] },
    ] };
    const mcForm = async (fields = true) => {
      const created = await form(A, 'live', MC_DEF);
      if (fields) await q("UPDATE web_forms SET email_tool_email_field='email', email_tool_consent_field='agree' WHERE id=$1", [created.id]);
      return { ...created, f: await live(created.publicKey) };
    };
    const jobsFor = (draftIds: string[]) => q<{ payload: Record<string, unknown>; dedupe_key: string; lane_key: string }>(
      "SELECT payload, dedupe_key, lane_key FROM jobs WHERE type='email_tools.push' AND tenant_id=$1 AND payload->>'subjectId' = ANY($2::text[])", [A, draftIds]);
    const fill = async (f: LiveForm, agree: unknown, finish = true) => {
      const token = (await open(f, {}))!.token!;
      await save(f, { token }, 0, { name: 'Asha' });
      if (finish) await save(f, { token }, 1, { email: 'asha@example.com', ...(agree === undefined ? {} : { agree }) }, true);
      return token;
    };
    const draftIds = async (formId: string) => (await q<{ id: string }>('SELECT id::text AS id FROM web_form_drafts WHERE form_id=$1', [formId])).map((r) => r.id);

    it('finishing with consent queues exactly one push in the same transaction, ids only', async () => {
      vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
      const { id, f } = await mcForm();
      await fill(f, true);
      const ids = await draftIds(id);
      expect(await jobsFor(ids)).toEqual([{ payload: { source: 'web_form', subjectId: ids[0] }, dedupe_key: `etp:wf:${ids[0]}`, lane_key: `email_tools:${A}` }]);
      expect(JSON.stringify(await jobsFor(ids))).not.toContain('asha@example.com');
    });

    it('a finish that rolls back queues nothing', async () => {
      vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
      const { id, f } = await mcForm();
      const token = await fill(f, true, false);
      await expect(inPublicFormTenant(f.accountId, async (tx) => {
        await saveStep(tx, f, { token }, 1, { email: 'asha@example.com', agree: true }, true);
        throw new Error('rolled back');
      })).rejects.toThrow('rolled back');
      expect(await jobsFor(await draftIds(id))).toEqual([]);
    });

    it('no consent, the switch off, a form without the fields or a step that does not finish queue nothing', async () => {
      vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
      const noConsent = await mcForm();
      await fill(noConsent.f, false);
      const notAnswered = await mcForm();
      await fill(notAnswered.f, undefined);
      const noFields = await mcForm(false);
      await fill(noFields.f, true);
      const notFinished = await mcForm();
      await fill(notFinished.f, true, false);
      vi.stubEnv('EMAIL_TOOLS_ENABLED', 'false');
      const off = await mcForm();
      await fill(off.f, true);
      const all = (await Promise.all([noConsent, notAnswered, noFields, notFinished, off].map((m) => draftIds(m.id)))).flat();
      expect(all).toHaveLength(5);
      expect(await jobsFor(all)).toEqual([]);
    });
  });
});
