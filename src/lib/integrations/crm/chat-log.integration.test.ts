/// <reference types="vite/client" />
// v2.1-i CRM chat notes on a real PostgreSQL, with a stand-in for HubSpot behind safeFetch: the resolve and hand-over trigger on every path,
// one note at most per resolve, only new lines, unclear outcomes, retries, privacy, tenancy, roles and the switch. Nothing leaves this process.
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

import { GET as LIST } from '@/app/api/integrations/crm/route';
import { PATCH } from '@/app/api/integrations/crm/[provider]/route';
import { POST as RETRY } from '@/app/api/integrations/crm/[provider]/log/[id]/retry/route';
import { pauseConversationForStaff } from '@/lib/ai/handoff';
import { databaseAdmin } from '@/lib/automations/admin-client';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withLeaseScope } from '@/lib/jobs/lease';
import { autoResolveIdle } from '@/lib/inbox/lifecycle';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { summarySupersededTx } from './chat-log';
import { crmWorkerTx } from './connection';
import { handleCrmSyncJob } from './sync';

const ACCESS = `test-access-${randomUUID()}`, REFRESH = `test-refresh-${randomUUID()}`;
const SCOPES = ['crm.objects.contacts.read', 'crm.objects.contacts.write', 'crm.objects.owners.read'];
const MARKER = `secretline${randomUUID().slice(0, 8)}`;
const INTERNAL = `internalnote${randomUUID().slice(0, 8)}`;
const SUMMARY = `summarytext${randomUUID().slice(0, 8)} wants a refund`;
type Reply = { ok: true; status: number; body: string } | { ok: false; error: string };
const reply = (status: number, body: unknown): Reply => ({ ok: true, status, body: JSON.stringify(body) });

/** The stand-in for HubSpot: it keeps the note bodies it was sent. */
const hub = {
  notes: [] as { body: string; contact: string }[], onNote: null as null | (() => Reply),
  reset() { Object.assign(this, { notes: [], onNote: null }); },
};
async function answer(url: string, init: { body?: string }): Promise<Reply> {
  const path = new URL(url).pathname;
  if (path.endsWith('/token')) return reply(200, { access_token: ACCESS, refresh_token: REFRESH, expires_in: 1800, hub_id: 4242, scopes: SCOPES });
  if (path.endsWith('/notes')) {
    const body = JSON.parse(init.body ?? '{}');
    if (hub.onNote) return hub.onNote();
    hub.notes.push({ body: body.properties.hs_note_body, contact: body.associations[0].to.id });
    return reply(201, { id: String(7000 + hub.notes.length) });
  }
  return reply(500, {});
}

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const P = { provider: 'hubspot' };
const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });

describe.skipIf(!fixtureDatabaseUrls())('CRM chat notes (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let serial = 0;

  const connection = async (t: TenantFixture, over: { status?: string; logChats?: boolean; logSummaries?: boolean } = {}) =>
    (await q<{ id: string }>(`INSERT INTO crm_connections(account_id,provider,credentials_enc,token_expires_at,external_account_id,external_label,status,connected_by,
        push_new_contacts,log_chats,log_ai_summaries)
      VALUES($1,'hubspot',$2,$3,'4242','Shop portal',$4,$5,false,$6,$7) RETURNING id::text AS id`,
    [t.accountId, encrypt(JSON.stringify({ access_token: ACCESS, refresh_token: REFRESH })), new Date(Date.now() + 1_800_000), over.status ?? 'active',
      t.users.owner.userId, over.logChats ?? true, over.logSummaries ?? false]))[0].id;
  let clock = Date.now() - 3_600_000;
  const message = async (t: TenantFixture, conversationId: string, text: string, sender = 'customer') => (await q<{ id: string }>(
    `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,$3,'text',$4,$5) RETURNING id::text AS id`,
    [t.accountId, conversationId, sender, text, new Date(clock += 1_000)]))[0].id;
  /** A WhatsApp chat of a new contact, linked to record 9001 unless said otherwise, with the given messages. */
  const chat = async (t: TenantFixture, connectionId: string | null, texts: string[] = [`${MARKER} hello`], linked = true) => {
    const phone = `9198${String(Date.now() % 100_000).padStart(5, '0')}${String(++serial).padStart(3, '0')}`;
    const contactId = (await q<{ id: string }>('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id::text AS id',
      [t.accountId, t.users.owner.userId, phone, 'Asha Secretname']))[0].id;
    const id = (await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,last_message_at)
      VALUES($1,$2,$3,'whatsapp',$4,now()) RETURNING id::text AS id`, [t.accountId, t.users.owner.userId, contactId, t.whatsappConfigId]))[0].id;
    const ids = [];
    for (const text of texts) ids.push(await message(t, id, text));
    if (linked && connectionId) await q("INSERT INTO crm_record_links(account_id,connection_id,contact_id,external_object,external_id,origin) VALUES($1,$2,$3,'contact','9001','found')",
      [t.accountId, connectionId, contactId]);
    return { id, contactId, phone, last: ids.at(-1) ?? null };
  };
  const setState = (t: TenantFixture, id: string, state: string) => withTenant(t.users.admin.context,
    (tx) => tx.$executeRaw`UPDATE conversations SET lifecycle_state=${state} WHERE account_id=${t.accountId}::uuid AND id=${id}::uuid`);
  const resolve = (t: TenantFixture, id: string) => setState(t, id, 'resolved');
  type Job = { id: string; payload: Record<string, unknown>; dedupe_key: string; lane_key: string };
  const jobs = (t: TenantFixture) => q<Job>(`SELECT id::text AS id, payload, dedupe_key, lane_key FROM jobs WHERE tenant_id=$1 AND type='crm.sync'
    AND payload->>'kind' IN ('chat_log','ai_summary') ORDER BY created_at, id`, [t.accountId]);
  const run = (t: TenantFixture, job: Job, attempts = 1) =>
    withLeaseScope(() => undefined, () => handleCrmSyncJob(t.accountId, job.payload, { attempts, maxAttempts: 5 }), job.id);
  const logRows = (t: TenantFixture) => q<{ id: string; kind: string; status: string; code: string | null; external_id: string | null; subject_id: string }>(
    'SELECT id::text AS id, kind, status, code, external_id, subject_id::text AS subject_id FROM crm_sync_log WHERE account_id=$1 ORDER BY created_at', [t.accountId]);
  const request = (t: TenantFixture, role: FixtureRole, method: string, path: string, body?: unknown, options = {}) =>
    signedRequest(t.users[role], method, `/api/integrations/crm${path}`, body, options);
  const retry = async (t: TenantFixture, id: string) => RETRY(await request(t, 'admin', 'POST', `/hubspot/log/${id}/retry`), ctx({ ...P, id }));

  beforeAll(async () => { pair = await createTenantPair({ label: 'v21i' }); }, 120_000);
  beforeEach(async () => {
    for (const [k, v] of Object.entries({ CRM_HUBSPOT_ENABLED: 'true', CRM_HUBSPOT_CLIENT_ID: 'cid', CRM_HUBSPOT_CLIENT_SECRET: 'test-only-secret',
      CRM_HUBSPOT_REDIRECT_URI: '', CRM_CHAT_LOG_ENABLED: 'true', APP_URL: 'https://app.test' }))
      vi.stubEnv(k, v);
    hub.reset();
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(answer);
    const accounts = [pair.a.accountId, pair.b.accountId];
    await q('DELETE FROM crm_connections WHERE account_id=ANY($1::uuid[])', [accounts]);
    await q("DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[]) AND type='crm.sync'", [accounts]);
    await q("DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[]) AND idempotency_key LIKE '%:crm:%'", [accounts]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('the trigger', () => {
    it('queues one chat_log job (ids only) in the resolving transaction, and nothing after a rollback', async () => {
      const conn = await connection(pair.a);
      const c = await chat(pair.a, conn);
      await expect(withTenant(pair.a.users.admin.context, async (tx) => {
        await tx.$executeRaw`UPDATE conversations SET lifecycle_state='resolved' WHERE account_id=${pair.a.accountId}::uuid AND id=${c.id}::uuid`;
        throw new Error('roll back');
      })).rejects.toThrow('roll back');
      expect(await jobs(pair.a)).toEqual([]);
      expect(await resolve(pair.a, c.id)).toBe(1);
      const queued = await jobs(pair.a);
      expect(queued).toHaveLength(1);
      expect(queued[0].payload).toEqual({ connectionId: conn, kind: 'chat_log', subjectId: c.last });
      expect(queued[0]).toMatchObject({ dedupe_key: `crm:${conn}:chat_log:${c.last}`, lane_key: `crm:${conn}` });
    });

    it('fires for the worker auto-resolve and for the AI hand-over through the admin client', async () => {
      const conn = await connection(pair.a, { logSummaries: true });
      const idle = await chat(pair.a, conn, [`${MARKER} thanks`]);
      await message(pair.a, idle.id, 'You are welcome', 'agent');
      await q('INSERT INTO workspace_inbox_settings(account_id,auto_resolve_after_hours) VALUES($1,24) ON CONFLICT (account_id) DO UPDATE SET auto_resolve_after_hours=24', [pair.a.accountId]);
      await q("UPDATE conversations SET last_message_at=now() - interval '3 days' WHERE id=$1", [idle.id]);
      expect(await withTenant({ accountId: pair.a.accountId, role: 'owner' }, (tx) => autoResolveIdle(tx, pair.a.accountId), getWorkerPrisma())).toBeGreaterThanOrEqual(1);
      await q('UPDATE workspace_inbox_settings SET auto_resolve_after_hours=NULL WHERE account_id=$1', [pair.a.accountId]);
      const [newest] = await q<{ id: string }>('SELECT id::text AS id FROM messages WHERE conversation_id=$1 ORDER BY created_at DESC LIMIT 1', [idle.id]);
      expect((await jobs(pair.a)).filter((j) => j.payload.kind === 'chat_log' && j.payload.subjectId === newest.id)).toHaveLength(1);

      const handed = await chat(pair.a, conn);
      await pauseConversationForStaff(databaseAdmin({ accountId: pair.a.accountId, userId: pair.a.users.owner.userId, role: 'owner' }),
        { accountId: pair.a.accountId, conversationId: handed.id, contactId: handed.contactId, summary: SUMMARY });
      const summaries = (await jobs(pair.a)).filter((j) => j.payload.kind === 'ai_summary');
      expect(summaries).toHaveLength(1);
      expect(summaries[0].payload).toEqual({ connectionId: conn, kind: 'ai_summary', subjectId: handed.last });
    });

    it('queues nothing when off, signed out, not linked, in Spam, without messages, or without a CRM', async () => {
      const noCrm = await chat(pair.a, null);
      expect(await resolve(pair.a, noCrm.id)).toBe(1);
      const off = await connection(pair.a, { logChats: false });
      expect(await resolve(pair.a, (await chat(pair.a, off)).id)).toBe(1);
      await q("UPDATE crm_connections SET log_chats=true, status='token_invalid' WHERE id=$1", [off]);
      expect(await resolve(pair.a, (await chat(pair.a, off)).id)).toBe(1);
      await q("UPDATE crm_connections SET status='active' WHERE id=$1", [off]);
      expect(await resolve(pair.a, (await chat(pair.a, off, undefined, false)).id)).toBe(1);
      const spam = await chat(pair.a, off);
      await q("UPDATE conversations SET spam_at=now(), spam_reason='manual' WHERE id=$1", [spam.id]);
      expect(await resolve(pair.a, spam.id)).toBe(1);
      expect(await resolve(pair.a, (await chat(pair.a, off, [])).id)).toBe(1);
      expect(await jobs(pair.a)).toEqual([]);
    });
  });

  describe('the note', () => {
    it('posts one note to the linked record, never twice, without internal notes, and only new lines after a reopen', async () => {
      const conn = await connection(pair.a);
      const c = await chat(pair.a, conn, [`${MARKER} first`, 'second']);
      await q('INSERT INTO conversation_notes(account_id,conversation_id,author_id,body) VALUES($1,$2,$3,$4)', [pair.a.accountId, c.id, pair.a.users.owner.userId, INTERNAL]);
      await resolve(pair.a, c.id);
      const [job] = await jobs(pair.a);
      await run(pair.a, job);
      expect(hub.notes).toHaveLength(1);
      expect(hub.notes[0].contact).toBe('9001');
      expect(hub.notes[0].body).toContain(`Customer: ${MARKER} first`);
      expect(hub.notes[0].body).toContain(`Open the chat: https://app.test/inbox?c=${c.id}`);
      expect(hub.notes[0].body).not.toContain(INTERNAL);
      await run(pair.a, job);
      expect(hub.notes).toHaveLength(1);
      expect(await logRows(pair.a)).toEqual([expect.objectContaining({ kind: 'chat_log', status: 'done', code: null, external_id: '9001', subject_id: c.last })]);
      expect((await q<{ last_synced_at: Date | null }>('SELECT last_synced_at FROM crm_connections WHERE id=$1', [conn]))[0].last_synced_at).not.toBeNull();

      // Resolving again with no new message: same subject, nothing queued or posted.
      await setState(pair.a, c.id, 'requesting');
      await resolve(pair.a, c.id);
      expect(await jobs(pair.a)).toHaveLength(1);
      // Reopened with a new message: the second note holds only that one.
      await setState(pair.a, c.id, 'requesting');
      await message(pair.a, c.id, 'third and new');
      await resolve(pair.a, c.id);
      const second = (await jobs(pair.a))[1];
      await run(pair.a, second);
      expect(hub.notes).toHaveLength(2);
      expect(hub.notes[1].body).toContain('Customer: third and new');
      expect(hub.notes[1].body).not.toMatch(/first|second/);
    });

    it('keeps microsecond bounds exact and leaves undelivered replies out', async () => {
      // As the senders write them: created_at from the database default now(), with microseconds.
      const live = async (conversationId: string, text: string, sender: string, status = 'sent') => (await q<{ id: string }>(
        `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status) VALUES($1,$2,$3,'text',$4,$5) RETURNING id::text AS id`,
        [pair.a.accountId, conversationId, sender, text, status]))[0].id;
      const conn = await connection(pair.a);
      const c = await chat(pair.a, conn, [`${MARKER} question`]);
      const reply = await live(c.id, 'reply one', 'agent');
      await live(c.id, 'never delivered', 'agent', 'failed');
      await resolve(pair.a, c.id);
      const [first] = await jobs(pair.a);
      expect(first.payload.subjectId).toBe(reply);
      await run(pair.a, first);
      expect(hub.notes).toHaveLength(1);
      expect(hub.notes[0].body).toContain('Team: reply one');
      expect(hub.notes[0].body).not.toContain('never delivered');

      await setState(pair.a, c.id, 'requesting');
      await live(c.id, 'later question', 'customer');
      await live(c.id, 'reply two', 'agent');
      await resolve(pair.a, c.id);
      const second = (await jobs(pair.a))[1];
      await run(pair.a, second);
      expect(hub.notes).toHaveLength(2);
      expect(hub.notes[1].body).toContain('Customer: later question');
      expect(hub.notes[1].body).toContain('Team: reply two');
      expect(hub.notes[1].body).not.toMatch(/reply one|never delivered/);
    });

    it('never posts the same range again after the job and the intent were purged', async () => {
      const conn = await connection(pair.a);
      const c = await chat(pair.a, conn, [`${MARKER} once`]);
      await resolve(pair.a, c.id);
      await run(pair.a, (await jobs(pair.a))[0]);
      expect(hub.notes).toHaveLength(1);
      // What data retention does after 30 days; the crm_sync_log row stays (90 days).
      await q("DELETE FROM jobs WHERE tenant_id=$1 AND type='crm.sync'", [pair.a.accountId]);
      await q("DELETE FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE '%:crm:%'", [pair.a.accountId]);
      await setState(pair.a, c.id, 'requesting');
      await resolve(pair.a, c.id);
      const again = await jobs(pair.a);
      expect(again).toHaveLength(1);
      await run(pair.a, again[0]);
      expect(hub.notes).toHaveLength(1);
      expect(await logRows(pair.a)).toEqual([expect.objectContaining({ kind: 'chat_log', status: 'done', subject_id: c.last })]);
    });

    it('sends the AI summary with the link; off queues nothing; a cleared summary is nothing new', async () => {
      const conn = await connection(pair.a, { logChats: false, logSummaries: true });
      const handoff = (c: { id: string; contactId: string }) => pauseConversationForStaff(
        databaseAdmin({ accountId: pair.a.accountId, userId: pair.a.users.owner.userId, role: 'owner' }),
        { accountId: pair.a.accountId, conversationId: c.id, contactId: c.contactId, summary: SUMMARY });
      const c = await chat(pair.a, conn);
      await handoff(c);
      await run(pair.a, (await jobs(pair.a))[0]);
      expect(hub.notes.map((n) => n.body)).toEqual([`AI hand-over summary<br>${SUMMARY}<br>Open the chat: https://app.test/inbox?c=${c.id}`]);

      const cleared = await chat(pair.a, conn);
      await handoff(cleared);
      await q('UPDATE conversations SET ai_handoff_summary=NULL WHERE id=$1', [cleared.id]);
      await run(pair.a, (await jobs(pair.a))[1]);
      expect(hub.notes).toHaveLength(1);
      expect((await logRows(pair.a)).at(-1)).toMatchObject({ kind: 'ai_summary', status: 'skipped', code: 'nothing_new' });

      await q('UPDATE crm_connections SET log_ai_summaries=false WHERE id=$1', [conn]);
      await handoff(await chat(pair.a, conn));
      expect(await jobs(pair.a)).toHaveLength(2);
    });

    it('a note whose retry waits (429) is covered by the next note after a reopen: no line lost or repeated', async () => {
      const conn = await connection(pair.a);
      const c = await chat(pair.a, conn, [`${MARKER} early`]);
      await resolve(pair.a, c.id);
      const [first] = await jobs(pair.a);
      hub.onNote = () => reply(429, {});
      await expect(run(pair.a, first, 1)).rejects.toMatchObject({ kind: 'rate_limited' });
      expect((await logRows(pair.a)).at(-1)).toMatchObject({ status: 'working' });
      hub.onNote = null;
      await setState(pair.a, c.id, 'requesting');
      await message(pair.a, c.id, 'later line');
      await resolve(pair.a, c.id);
      await run(pair.a, (await jobs(pair.a))[1]);
      expect(hub.notes).toHaveLength(1);
      expect(hub.notes[0].body).toContain(`Customer: ${MARKER} early`);
      expect(hub.notes[0].body).toContain('Customer: later line');
      // The first job's retry adds nothing: the later note holds its lines.
      await run(pair.a, first, 2);
      expect(hub.notes).toHaveLength(1);
      expect((await logRows(pair.a)).find((r) => r.subject_id === first.payload.subjectId)).toMatchObject({ status: 'skipped', code: 'nothing_new' });
    });

    it('an unknown note is no bound for the next one, and its Send again after that note repeats nothing', async () => {
      const conn = await connection(pair.a);
      const c = await chat(pair.a, conn, [`${MARKER} unclear`]);
      await resolve(pair.a, c.id);
      const [first] = await jobs(pair.a);
      hub.onNote = () => ({ ok: false as const, error: 'timeout' });
      await expect(run(pair.a, first)).rejects.toBeInstanceOf(UncertainDispatchError);
      const row = (await logRows(pair.a)).at(-1)!;
      expect(row).toMatchObject({ status: 'unknown' });
      hub.onNote = null;
      await setState(pair.a, c.id, 'requesting');
      await message(pair.a, c.id, 'after the unclear one');
      await resolve(pair.a, c.id);
      await run(pair.a, (await jobs(pair.a))[1]);
      expect(hub.notes).toHaveLength(1);
      expect(hub.notes[0].body).toContain(`Customer: ${MARKER} unclear`);
      expect(hub.notes[0].body).toContain('Customer: after the unclear one');
      expect((await retry(pair.a, row.id)).status).toBe(200);
      await run(pair.a, first);
      expect(hub.notes).toHaveLength(1);
      expect((await logRows(pair.a)).find((r) => r.id === row.id)).toMatchObject({ status: 'skipped', code: 'nothing_new' });
    });

    it('a note the CRM took before the worker died (intent accepted, row still working) bounds the next note: no line repeated', async () => {
      const conn = await connection(pair.a);
      const c = await chat(pair.a, conn, [`${MARKER} taken`]);
      await resolve(pair.a, c.id);
      const [first] = await jobs(pair.a);
      await run(pair.a, first);
      expect(hub.notes).toHaveLength(1);
      // The crash window: the CRM took the note and the intent is accepted, but 'done' was never written.
      await q("UPDATE crm_sync_log SET status='working', external_id=NULL WHERE account_id=$1 AND subject_id=$2", [pair.a.accountId, first.payload.subjectId]);
      await setState(pair.a, c.id, 'requesting');
      await message(pair.a, c.id, 'after the crash');
      await resolve(pair.a, c.id);
      await run(pair.a, (await jobs(pair.a))[1]);
      expect(hub.notes).toHaveLength(2);
      expect(hub.notes[1].body).toContain('Customer: after the crash');
      expect(hub.notes[1].body).not.toContain('taken');
      // The first job's retry settles its row without a call.
      await run(pair.a, first, 2);
      expect(hub.notes).toHaveLength(2);
      expect((await logRows(pair.a)).find((r) => r.subject_id === first.payload.subjectId)).toMatchObject({ status: 'done' });
    });

    it("a later note the CRM took before the worker died covers an earlier unknown one: its Send again repeats nothing", async () => {
      const conn = await connection(pair.a);
      const c = await chat(pair.a, conn, [`${MARKER} unclear again`]);
      await resolve(pair.a, c.id);
      const [first] = await jobs(pair.a);
      hub.onNote = () => ({ ok: false as const, error: 'timeout' });
      await expect(run(pair.a, first)).rejects.toBeInstanceOf(UncertainDispatchError);
      const row = (await logRows(pair.a)).at(-1)!;
      hub.onNote = null;
      await setState(pair.a, c.id, 'requesting');
      await message(pair.a, c.id, 'later and taken');
      await resolve(pair.a, c.id);
      const second = (await jobs(pair.a))[1];
      await run(pair.a, second);
      expect(hub.notes).toHaveLength(1);
      await q("UPDATE crm_sync_log SET status='working', external_id=NULL WHERE account_id=$1 AND subject_id=$2", [pair.a.accountId, second.payload.subjectId]);
      expect((await retry(pair.a, row.id)).status).toBe(200);
      await run(pair.a, first);
      expect(hub.notes).toHaveLength(1);
      expect((await logRows(pair.a)).find((r) => r.id === row.id)).toMatchObject({ status: 'skipped', code: 'nothing_new' });
    });

    // Lines are 'early1'.. and 'late1'..; the second case has the later note carry part of the failed range.
    it.each([
      { name: 'the whole failed range', early: [50, 50, 50], late: Array<number>(25).fill(600), missing: ['early1', 'early2', 'early3'] },
      { name: 'part of the failed range', early: Array<number>(10).fill(900), late: Array<number>(5).fill(900), missing: ['early1', 'early2', 'early3'] },
    ])("a failed note whose lines the next note's cap left out ($name) is sent by Try again, once", async ({ early, late, missing }) => {
      const conn = await connection(pair.a);
      const line = (prefix: string) => (size: number, i: number) => `${prefix}${i + 1} ${'x'.repeat(size)}`;
      const linesOf = (body: string): string[] => body.match(/(early|late)\d+/g) ?? [];
      const c = await chat(pair.a, conn, early.map(line('early')));
      await resolve(pair.a, c.id);
      const [first] = await jobs(pair.a);
      hub.onNote = () => reply(400, { category: 'VALIDATION_ERROR' });
      await run(pair.a, first);
      const row = (await logRows(pair.a))[0];
      expect(row.status).toBe('failed');
      hub.onNote = null;

      await setState(pair.a, c.id, 'requesting');
      for (const text of late.map(line('late'))) await message(pair.a, c.id, text);
      // As the senders write them: created_at has microseconds, which a JS Date would lose.
      await q("UPDATE messages SET created_at=created_at + interval '7 microseconds' WHERE conversation_id=$1", [c.id]);
      await resolve(pair.a, c.id);
      const second = (await jobs(pair.a))[1];
      await run(pair.a, second);
      expect(hub.notes).toHaveLength(1);
      expect(hub.notes[0].body).toContain('(earlier messages left out)');
      const carried = linesOf(hub.notes[0].body);
      // Every line of the chat that note left out and the failed one held, and no other.
      expect(early.map((_, i) => `early${i + 1}`).filter((name) => !carried.includes(name))).toEqual(missing);

      expect((await retry(pair.a, row.id)).status).toBe(200);
      const retried = (await jobs(pair.a)).at(-1)!;
      await run(pair.a, retried);
      expect(hub.notes).toHaveLength(2);
      expect(linesOf(hub.notes[1].body)).toEqual(missing);
      expect((await logRows(pair.a)).find((r) => r.id === row.id)).toMatchObject({ status: 'done' });
      await run(pair.a, retried);
      await run(pair.a, first);
      expect(hub.notes).toHaveLength(2);
      expect(await q(`SELECT g.through_at=m.created_at AS exact FROM crm_sync_log g JOIN messages m ON m.conversation_id=$2 AND m.content_text LIKE $3
        WHERE g.account_id=$1 AND g.subject_id=$4`, [pair.a.accountId, c.id, `${carried[0]} %`, second.payload.subjectId])).toEqual([{ exact: true }]);
    });

    it.each([
      // Like WhatsApp: customer messages have whole-second times. The cap of the next note cuts inside a group of one second.
      { name: 'the character cap', early: Array<number>(6).fill(900), late: Array<number>(10).fill(900), group: [3, 4, 5], carried: ['early6'] },
      { name: 'the 200-message cap', early: Array<number>(6).fill(1), late: Array<number>(197).fill(1), group: [3, 4, 5], carried: ['early6'] },
    ])('messages of the same second on both sides of $name are each sent exactly once', async ({ early, late, group, carried }) => {
      const conn = await connection(pair.a);
      const line = (prefix: string) => (size: number, i: number) => `${prefix}${i + 1} ${'x'.repeat(size)}`;
      const linesOf = (body: string): string[] => body.match(/(early|late)\d+/g) ?? [];
      const c = await chat(pair.a, conn, early.map(line('early')));
      await q(`UPDATE messages SET created_at=(SELECT date_trunc('second', min(created_at)) FROM messages WHERE conversation_id=$1 AND split_part(content_text,' ',1)=ANY($2))
        WHERE conversation_id=$1 AND split_part(content_text,' ',1)=ANY($2)`, [c.id, group.map((n) => `early${n}`)]);
      await resolve(pair.a, c.id);
      const [first] = await jobs(pair.a);
      hub.onNote = () => reply(400, { category: 'VALIDATION_ERROR' });
      await run(pair.a, first);
      const row = (await logRows(pair.a))[0];
      expect(row.status).toBe('failed');
      hub.onNote = null;

      await setState(pair.a, c.id, 'requesting');
      for (const text of late.map(line('late'))) await message(pair.a, c.id, text);
      await resolve(pair.a, c.id);
      await run(pair.a, (await jobs(pair.a))[1]);
      const lateNames = late.map((_, i) => `late${i + 1}`);
      expect(linesOf(hub.notes[0].body)).toEqual([...carried, ...lateNames]);

      expect((await retry(pair.a, row.id)).status).toBe(200);
      await run(pair.a, (await jobs(pair.a)).at(-1)!);
      expect(hub.notes).toHaveLength(2);
      const all = hub.notes.flatMap((n) => linesOf(n.body));
      expect(all).toHaveLength(early.length + late.length);
      expect(new Set(all)).toEqual(new Set([...early.map((_, i) => `early${i + 1}`), ...lateNames]));
      expect((await logRows(pair.a)).find((r) => r.id === row.id)).toMatchObject({ status: 'done' });
    });

    it('the newer-summary check finds jobs by key (an index), never by scanning job payloads', async () => {
      const conn = await connection(pair.a, { logChats: false, logSummaries: true });
      const c = await chat(pair.a, conn, [`${MARKER} one`, 'two']);
      // Finished jobs are kept 30 days: with a realistic table the planner shows whether a lookup can use an index.
      await q(`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,status) SELECT 'crm.sync',$1::uuid,
        jsonb_build_object('kind','contact_push','connectionId',$2::text,'subjectId',gen_random_uuid()::text),'v21i-bulk:'||$1::text||':'||g,'done'
        FROM generate_series(1,5000) g`, [pair.a.accountId, conn]);
      await q('ANALYZE jobs');
      const plan = await crmWorkerTx(pair.a.accountId, async (tx) => {
        let out: unknown = null;
        const explaining = { $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
          out = await tx.$queryRaw(Prisma.sql([`EXPLAIN (FORMAT JSON) ${strings[0]}`, ...strings.slice(1)], ...values));
          return [{ superseded: false }];
        } } as unknown as TenantTransaction;
        await summarySupersededTx(explaining, pair.a.accountId, conn, c.last!);
        return out;
      });
      const nodes: { type: string; relation?: string; cond?: string }[] = [];
      const walk = (v: unknown): void => {
        if (typeof v === 'string' && v.trim().startsWith('[')) return walk(JSON.parse(v));
        if (Array.isArray(v)) return v.forEach(walk);
        if (!v || typeof v !== 'object') return;
        const o = v as Record<string, unknown>;
        if (typeof o['Node Type'] === 'string') {
          nodes.push({ type: o['Node Type'], relation: o['Relation Name'] as string | undefined, cond: o['Index Cond'] as string | undefined });
        }
        Object.values(o).forEach(walk);
      };
      walk(plan);
      const onJobs = nodes.filter((n) => n.relation === 'jobs');
      expect(onJobs.length).toBeGreaterThan(0);
      expect(onJobs.every((n) => n.cond?.includes('dedupe_key'))).toBe(true);
    });

    it('each hand-over sends its own summary: an older job left behind by a newer hand-over sends nothing', async () => {
      const conn = await connection(pair.a, { logChats: false, logSummaries: true });
      const admin = databaseAdmin({ accountId: pair.a.accountId, userId: pair.a.users.owner.userId, role: 'owner' });
      const c = await chat(pair.a, conn);
      await pauseConversationForStaff(admin, { accountId: pair.a.accountId, conversationId: c.id, contactId: c.contactId, summary: 'first summary' });
      // The team gave the chat back to the AI; the customer asked again and the AI handed over again.
      await q('UPDATE conversations SET bot_paused=false, ai_autoreply_disabled=false WHERE id=$1', [c.id]);
      await message(pair.a, c.id, 'one more question');
      await pauseConversationForStaff(admin, { accountId: pair.a.accountId, conversationId: c.id, contactId: c.contactId, summary: SUMMARY });
      const [older, newer] = await jobs(pair.a);
      expect(newer.payload.subjectId).not.toBe(older.payload.subjectId);
      await run(pair.a, older);
      expect(hub.notes).toHaveLength(0);
      expect((await logRows(pair.a)).at(-1)).toMatchObject({ kind: 'ai_summary', status: 'skipped', code: 'nothing_new' });
      await run(pair.a, newer);
      expect(hub.notes.map((n) => n.body)).toEqual([`AI hand-over summary<br>${SUMMARY}<br>Open the chat: https://app.test/inbox?c=${c.id}`]);
    });

    it('skips a contact who is no longer linked (Try again works once linked) or who opted out', async () => {
      const conn = await connection(pair.a);
      const c = await chat(pair.a, conn);
      await resolve(pair.a, c.id);
      await q('DELETE FROM crm_record_links WHERE contact_id=$1', [c.contactId]);
      await run(pair.a, (await jobs(pair.a))[0]);
      const [row] = await logRows(pair.a);
      expect(row).toMatchObject({ status: 'skipped', code: 'not_linked' });
      await q("INSERT INTO crm_record_links(account_id,connection_id,contact_id,external_object,external_id,origin) VALUES($1,$2,$3,'contact','9001','found')",
        [pair.a.accountId, conn, c.contactId]);
      expect((await retry(pair.a, row.id)).status).toBe(200);
      await run(pair.a, (await jobs(pair.a)).at(-1)!);
      expect(hub.notes).toHaveLength(1);

      for (const column of ['opted_out_at', 'instagram_opted_out_at', 'messenger_opted_out_at']) {
        const out = await chat(pair.a, conn);
        await q(`UPDATE contacts SET ${column}=now() WHERE id=$1`, [out.contactId]);
        await resolve(pair.a, out.id);
        await run(pair.a, (await jobs(pair.a)).at(-1)!);
        expect(hub.notes).toHaveLength(1);
        expect((await logRows(pair.a)).at(-1)).toMatchObject({ status: 'skipped', code: 'opted_out' });
      }
    });
  });

  describe('outcomes', () => {
    it('an unclear outcome is never re-sent by itself; Send again sends once more, It was sent settles the row', async () => {
      const conn = await connection(pair.a);
      for (const fail of [() => ({ ok: false as const, error: 'timeout' }), () => reply(503, {})]) {
        hub.reset();
        const c = await chat(pair.a, conn);
        await resolve(pair.a, c.id);
        const job = (await jobs(pair.a)).at(-1)!;
        hub.onNote = fail;
        await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
        const row = (await logRows(pair.a)).at(-1)!;
        expect(row).toMatchObject({ status: 'unknown', code: 'outcome_unknown' });
        const key = `${pair.a.accountId}:crm:${conn}:${c.last}:chat_log`;
        expect((await q<{ status: string }>('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [key]))[0].status).toBe('unknown');
        hub.onNote = null;
        const calls = h.safeFetch.mock.calls.length;
        await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
        expect(h.safeFetch.mock.calls.length).toBe(calls);
        expect((await retry(pair.a, row.id)).status).toBe(200);
        await run(pair.a, job);
        expect(hub.notes).toHaveLength(1);
        expect((await logRows(pair.a)).at(-1)).toMatchObject({ status: 'done' });
      }

      const c = await chat(pair.a, conn);
      await resolve(pair.a, c.id);
      hub.onNote = () => reply(500, {});
      await expect(run(pair.a, (await jobs(pair.a)).at(-1)!)).rejects.toBeInstanceOf(UncertainDispatchError);
      const [intent] = await q<{ id: string }>('SELECT id::text AS id FROM outbound_intents WHERE idempotency_key=$1', [`${pair.a.accountId}:crm:${conn}:${c.last}:chat_log`]);
      await resolveNeedsReview({ accountId: pair.a.accountId, userId: pair.a.users.owner.userId, role: 'owner' }, intent.id, 'was_sent');
      expect((await logRows(pair.a)).at(-1)).toMatchObject({ status: 'done', code: 'marked_sent' });
    });

    it('a definite refusal fails with a code and Try again sends once; rate limits are retried while attempts remain', async () => {
      const conn = await connection(pair.a);
      const c = await chat(pair.a, conn);
      await resolve(pair.a, c.id);
      hub.onNote = () => reply(400, { category: 'VALIDATION_ERROR' });
      await run(pair.a, (await jobs(pair.a))[0]);
      const row = (await logRows(pair.a))[0];
      expect(row.status).toBe('failed');
      expect(row.code).toBeTruthy();
      hub.onNote = null;
      expect((await retry(pair.a, row.id)).status).toBe(200);
      const retried = (await jobs(pair.a)).at(-1)!;
      expect(retried.dedupe_key).toMatch(/^crm-retry:/);
      await run(pair.a, retried);
      await run(pair.a, retried);
      expect(hub.notes).toHaveLength(1);

      const busy = await chat(pair.a, conn);
      await resolve(pair.a, busy.id);
      const job = (await jobs(pair.a)).at(-1)!;
      hub.onNote = () => reply(429, {});
      await expect(run(pair.a, job, 1)).rejects.toMatchObject({ kind: 'rate_limited' });
      await run(pair.a, job, 5);
      expect((await logRows(pair.a)).at(-1)).toMatchObject({ status: 'failed', code: 'rate_limited' });
    });
  });

  describe('Needs review', () => {
    it('names the contact and the chat of an unclear chat note and summary, to their own workspace only', async () => {
      const conn = await connection(pair.a, { logSummaries: true });
      const c = await chat(pair.a, conn);
      await pauseConversationForStaff(databaseAdmin({ accountId: pair.a.accountId, userId: pair.a.users.owner.userId, role: 'owner' }),
        { accountId: pair.a.accountId, conversationId: c.id, contactId: c.contactId, summary: SUMMARY });
      await resolve(pair.a, c.id);
      const queued = await jobs(pair.a);
      expect(queued.map((j) => j.payload.kind).sort()).toEqual(['ai_summary', 'chat_log']);
      hub.onNote = () => reply(503, {});
      for (const job of queued) await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
      const list = async (t: TenantFixture) => (await listNeedsReview(t.users.owner.context, { kind: 'crm' })).items;
      const item = expect.objectContaining({ contact: { id: c.contactId, name: 'Asha Secretname' }, conversation_id: c.id });
      expect(await list(pair.a)).toEqual([item, item]);
      expect(await list(pair.b)).toEqual([]);
    });
  });

  describe('privacy and tenancy', () => {
    it('keeps text out of payloads, the log and console output', async () => {
      const spies = (['warn', 'error', 'log', 'info'] as const).map((name) => vi.spyOn(console, name));
      const conn = await connection(pair.a, { logSummaries: true });
      const c = await chat(pair.a, conn);
      await pauseConversationForStaff(databaseAdmin({ accountId: pair.a.accountId, userId: pair.a.users.owner.userId, role: 'owner' }),
        { accountId: pair.a.accountId, conversationId: c.id, contactId: c.contactId, summary: SUMMARY });
      await resolve(pair.a, c.id);
      const queued = await jobs(pair.a);
      expect(queued).toHaveLength(2);
      for (const job of queued) expect(Object.keys(job.payload).sort()).toEqual(['connectionId', 'kind', 'subjectId']);
      hub.onNote = () => reply(503, {});
      await expect(run(pair.a, queued[0])).rejects.toBeInstanceOf(UncertainDispatchError);
      hub.onNote = () => reply(400, {});
      await run(pair.a, queued[1]);
      const stored = JSON.stringify(await q('SELECT row_to_json(g) AS r FROM crm_sync_log g WHERE account_id=$1', [pair.a.accountId]))
        + JSON.stringify(await q('SELECT payload, last_error FROM jobs WHERE tenant_id=$1', [pair.a.accountId]))
        + JSON.stringify(await q('SELECT last_error FROM outbound_intents WHERE account_id=$1', [pair.a.accountId]));
      const printed = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
      for (const secret of [MARKER, 'summarytext', c.phone, ACCESS, REFRESH]) {
        expect(stored, secret).not.toContain(secret);
        expect(printed, secret).not.toContain(secret);
      }
    });

    it('keeps each workspace to its own connection, log and settings; members see no chat-log settings', async () => {
      const conn = await connection(pair.a);
      const c = await chat(pair.a, conn);
      await resolve(pair.a, c.id);
      const [job] = await jobs(pair.a);
      await run(pair.a, job);
      const calls = h.safeFetch.mock.calls.length;
      await handleCrmSyncJob(pair.b.accountId, job.payload, { attempts: 1, maxAttempts: 5 });
      expect(h.safeFetch.mock.calls.length).toBe(calls);
      expect(await withTenant(pair.b.users.owner.context, (tx) => tx.$queryRaw`SELECT id FROM crm_sync_log`)).toEqual([]);
      const theirs = await connection(pair.b, { logChats: false });
      expect((await PATCH(await request(pair.b, 'owner', 'PATCH', '/hubspot', { log_chats: true }), ctx(P))).status).toBe(200);
      expect(await q('SELECT id::text AS id, log_chats FROM crm_connections WHERE id=ANY($1::uuid[]) ORDER BY log_chats', [[conn, theirs]]))
        .toEqual(expect.arrayContaining([{ id: conn, log_chats: true }, { id: theirs, log_chats: true }]));
      const member = await (await LIST(await request(pair.a, 'agent', 'GET', ''))).json();
      expect(member.providers.find((p: { provider: string }) => p.provider === 'hubspot').connection.settings).toBeNull();
      const admin = await (await LIST(await request(pair.a, 'admin', 'GET', ''))).json();
      expect(admin.providers.find((p: { provider: string }) => p.provider === 'hubspot').connection.settings.chat_log).toEqual({ log_chats: true, log_ai_summaries: false });
    });

    it('only an admin with origin and CSRF proof changes the switches; the app role cannot touch other columns', async () => {
      const conn = await connection(pair.a, { logChats: false });
      const patch = async (role: FixtureRole, options = {}) => PATCH(await request(pair.a, role, 'PATCH', '/hubspot', { log_chats: true }, options), ctx(P));
      expect((await patch('agent')).status).toBe(403);
      expect((await patch('admin', { omitCsrf: true })).status).toBe(403);
      expect((await patch('admin', { origin: 'https://evil.example' })).status).toBe(403);
      expect((await q('SELECT log_chats FROM crm_connections WHERE id=$1', [conn]))[0]).toEqual({ log_chats: false });
      expect((await PATCH(await request(pair.a, 'admin', 'PATCH', '/hubspot', { log_chats: 'yes' }), ctx(P))).status).toBe(400);
      const ok = await patch('admin');
      expect(ok.status).toBe(200);
      expect((await ok.json()).settings.chat_log).toEqual({ log_chats: true, log_ai_summaries: false });
      expect((await q('SELECT metadata FROM audit_logs WHERE account_id=$1 AND action=$2 ORDER BY created_at DESC LIMIT 1',
        [pair.a.accountId, 'integrations.crm_settings']))[0]).toMatchObject({ metadata: expect.objectContaining({ log_chats: true }) });
      for (const column of ['status', 'credentials_enc'] as const)
        await expect(withTenant(pair.a.users.admin.context, (tx) => tx.$executeRawUnsafe(`UPDATE crm_connections SET ${column}=${column} WHERE account_id=$1::uuid`,
          pair.a.accountId)), column).rejects.toThrow(/permission denied/);
    });
  });

  describe('with CRM_CHAT_LOG_ENABLED unset', () => {
    it('hides the switches, refuses changes, drops queued jobs without a call or a row, and resolving still works', async () => {
      vi.stubEnv('CRM_CHAT_LOG_ENABLED', '');
      const conn = await connection(pair.a);
      const admin = await (await LIST(await request(pair.a, 'admin', 'GET', ''))).json();
      expect(admin.providers.find((p: { provider: string }) => p.provider === 'hubspot').connection.settings).not.toHaveProperty('chat_log');
      const refused = await PATCH(await request(pair.a, 'admin', 'PATCH', '/hubspot', { log_chats: false }), ctx(P));
      expect(refused.status).toBe(503);
      expect((await refused.json()).code).toBe('not_enabled');
      const c = await chat(pair.a, conn);
      expect(await resolve(pair.a, c.id)).toBe(1);
      const [job] = await jobs(pair.a);
      await run(pair.a, job);
      expect(h.safeFetch).not.toHaveBeenCalled();
      expect(await logRows(pair.a)).toEqual([]);
    });
  });
});
