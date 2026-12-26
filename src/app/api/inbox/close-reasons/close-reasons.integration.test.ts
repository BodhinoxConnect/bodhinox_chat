// A04 (203, 229): closing by minutes and closing reasons on a real PostgreSQL, through the real routes with real sessions,
// CSRF and RLS. A compulsory reason holds on every way a member closes, and on none of the others.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { runAutomationById } from '@/lib/automations/engine';
import { databaseAdmin } from '@/lib/automations/admin-client';
import type { QuerySpec, Row } from '@/lib/data/types';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runActions } from '@/lib/flows/nodes/actions';
import { listInboxConversations } from '@/lib/inbox/conversation-list';
import { parseListQuery } from '@/lib/inbox/inbox-filters';
import { runAutoResolve } from '@/lib/inbox/lifecycle';
import { withJobScope } from '@/lib/jobs/scope';
import { EXPORT_DOMAINS } from '@/lib/jobs/workspace-export';
import { executeQuery } from '@/lib/repositories/crm';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

import { PATCH as patchReason } from './[id]/route';
import { GET as getReasons, POST as postReason, PUT as putReasons } from './route';
import { PATCH as plainSave } from '../../crm/[resource]/route';
import { GET as getHandling } from '../../conversations/[id]/handling/route';
import { POST as postResolve } from '../../conversations/[id]/resolve/route';
import { POST as postBulk } from '../conversations/bulk/route';
import { GET as getSettings, PUT as putSettings } from '../settings/route';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('next/cache', () => ({ revalidateTag: vi.fn(), revalidatePath: vi.fn(), updateTag: vi.fn(), unstable_cache: (fn: unknown) => fn, cacheTag: vi.fn(), cacheLife: vi.fn() }));

const databases = fixtureDatabaseUrls();
const q = (sql: string, params: unknown[] = []) => fixtureOwnerPool().query(sql, params);
const answer = async (response: Response) => ({ status: response.status, body: await response.json() });

describe.skipIf(!databases)('[TEN-01][SEC-03] closing tools (A04)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture;
  let owner: FixtureUser, agent: FixtureUser, viewer: FixtureUser;
  let n = 0;

  const reasons = async (user = owner) => answer(await callRoute(getReasons, await signedRequest(user, 'GET', '/api/inbox/close-reasons')));
  const addReason = async (name: unknown, user = owner) => answer(await callRoute(postReason, await signedRequest(user, 'POST', '/api/inbox/close-reasons', { name })));
  const sort = async (ids: unknown, user = owner) => answer(await callRoute(putReasons, await signedRequest(user, 'PUT', '/api/inbox/close-reasons', { ids })));
  const change = async (id: string, body: unknown, user = owner) =>
    answer(await callRoute(patchReason, await signedRequest(user, 'PATCH', `/api/inbox/close-reasons/${id}`, body), { id }));
  // Straight into the table: the routes allow 60 changes a minute.
  const newReason = async () => (await q('INSERT INTO conversation_close_reasons(account_id,name,position) VALUES($1,$2,$3) RETURNING id::text', [a.accountId, `Reason ${++n}`, n])).rows[0].id as string;
  const resolve = async (id: string, body?: unknown, user = agent) =>
    answer(await callRoute(postResolve, await signedRequest(user, 'POST', `/api/conversations/${id}/resolve`, body), { id }));
  const bulk = async (ids: string[], extra: Record<string, unknown> = {}, user = agent) =>
    answer(await callRoute(postBulk, await signedRequest(user, 'POST', '/api/inbox/conversations/bulk', { action: { type: 'resolve', ...extra }, target: { ids } })));
  const plain = async (id: string, values: Row, user = agent) => {
    const filters = encodeURIComponent(JSON.stringify([{ field: 'id', op: 'eq', value: id }]));
    return answer(await callRoute(plainSave, await signedRequest(user, 'PATCH', `/api/crm/conversations?filters=${filters}`, values), { resource: 'conversations' }));
  };
  const settings = async () => (await answer(await callRoute(getSettings, await signedRequest(owner, 'GET', '/api/inbox/settings')))).body;
  const saveSettings = async (patch: Record<string, unknown>, user = owner) =>
    answer(await callRoute(putSettings, await signedRequest(user, 'PUT', '/api/inbox/settings', { timezone: 'Asia/Kolkata', working_hours: {}, ...patch })));
  const compulsory = async () => {
    const id = await newReason();
    expect((await saveSettings({ close_reason_mode: 'compulsory' })).status).toBe(200);
    return id;
  };

  async function chat(minutesAgo = 0, sender: 'customer' | 'agent' = 'agent'): Promise<string> {
    const contact = (await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id::text', [a.accountId, owner.userId, `97${String(Date.now()).slice(-6)}${1000 + ++n}`, 'Close'])).rows[0].id;
    const id = (await q("INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_at) VALUES($1,$2,$3,'open',now()-make_interval(mins=>$4)) RETURNING id::text",
      [a.accountId, owner.userId, contact, minutesAgo])).rows[0].id;
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,$3,'text','hello',now()-make_interval(mins=>$4))",
      [a.accountId, id, sender, minutesAgo]);
    await q('UPDATE conversations SET last_message_at=now()-make_interval(mins=>$2) WHERE id=$1', [id, minutesAgo]);
    return id;
  }
  const row = async (id: string) => (await q('SELECT status, close_reason_id::text AS reason, resolved_by::text AS by FROM conversations WHERE id=$1', [id])).rows[0];
  const history = async (id: string) =>
    (await answer(await callRoute(getHandling, await signedRequest(viewer, 'GET', `/api/conversations/${id}/handling`), { id }))).body.events as { kind: string; close_reason?: { id: string; name: string } }[];

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'close' });
    a = pair.a;
    ({ owner, agent, viewer } = a.users);
  }, 120_000);
  beforeEach(() => vi.stubEnv('INBOX_CLOSE_TOOLS_ENABLED', 'true'));
  afterEach(async () => {
    vi.unstubAllEnvs();
    await q('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [a.accountId]);
    await q('DELETE FROM scheduled_replies WHERE account_id=$1', [a.accountId]);
    await q('UPDATE conversation_close_reasons SET archived_at=now() WHERE account_id=$1 AND archived_at IS NULL', [a.accountId]);
  });
  afterAll(async () => {
    // Deleting the workspace also deletes chats and history that point at its reasons.
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 120_000);

  describe('the list of reasons', () => {
    it('is written by admins, read by every member, sorted, renamed and archived, never deleted', async () => {
      const one = await addReason('  Sold   out ');
      expect(one).toEqual({ status: 201, body: { reason: { id: expect.any(String), name: 'Sold out', position: 0, archived: false } } });
      const two = (await addReason('Spam ☎️', a.users.admin)).body.reason;
      expect(two.position).toBe(1);
      expect((await addReason('SOLD OUT')).body.code).toBe('name_taken');
      for (const name of ['', '   ', 'x'.repeat(41), 5, null]) expect(await addReason(name)).toMatchObject({ status: 400, body: { code: 'invalid_name' } });
      expect((await addReason('😀'.repeat(40))).status).toBe(201);
      const active = (await reasons(viewer)).body.reasons.filter((r: { archived: boolean }) => !r.archived);
      expect(active.map((r: { name: string }) => r.name)).toEqual(['Sold out', 'Spam ☎️', '😀'.repeat(40)]);

      const ids = active.map((r: { id: string }) => r.id).reverse();
      expect((await sort(ids)).body.reasons.slice(0, 3).map((r: { id: string; position: number }) => [r.id, r.position])).toEqual(ids.map((id: string, i: number) => [id, i]));
      for (const bad of [ids.slice(1), [...ids, ids[0]], [ids[0], ids[0], ids[1]], [...ids.slice(1), randomUUID()], 'x']) expect(await sort(bad)).toMatchObject({ status: 400, body: { code: 'invalid_order' } });

      expect((await change(two.id, { name: 'Junk' })).body.reason).toMatchObject({ name: 'Junk', archived: false });
      expect((await change(two.id, { name: 'sold out' })).body.code).toBe('name_taken');
      expect((await change(two.id, { archived: true })).body.reason).toMatchObject({ name: 'Junk', archived: true });
      expect((await addReason('junk')).body.code).toBe('name_taken');
      expect((await change(two.id, { archived: false })).body.reason).toMatchObject({ archived: false, position: 3 });
      expect((await change(two.id, { archived: 'yes' })).body.code).toBe('invalid_archived');
      expect((await change(two.id, {})).body.code).toBe('invalid_name');
    });

    it('refuses agents and viewers, another workspace, and everybody while the switch is off', async () => {
      const id = await newReason();
      for (const user of [agent, viewer])
        for (const refused of [await addReason('No', user), await sort([id], user), await change(id, { name: 'No' }, user), await saveSettings({ close_reason_mode: 'ask' }, user)]) expect(refused.status).toBe(403);
      expect(await change(id, { name: 'Taken' }, pair.b.users.owner)).toMatchObject({ status: 404, body: { code: 'not_found' } });
      expect((await reasons(pair.b.users.owner)).body).toEqual({ mode: 'off', reasons: [] });
      // The database agrees, whatever a route does.
      await expect(withTenant(agent.context, (tx) => tx.$executeRaw`INSERT INTO conversation_close_reasons(account_id,name) VALUES(${a.accountId}::uuid,'Agent')`)).rejects.toThrow(/row-level security/);
      expect(await withTenant(agent.context, (tx) => tx.$executeRaw`UPDATE conversation_close_reasons SET name='Agent' WHERE id=${id}::uuid`)).toBe(0);
      expect(await withTenant(pair.b.context, (tx) => tx.$executeRaw`UPDATE conversation_close_reasons SET name='B' WHERE id=${id}::uuid`)).toBe(0);
      await expect(withTenant(owner.context, (tx) => tx.$executeRaw`DELETE FROM conversation_close_reasons WHERE id=${id}::uuid`)).rejects.toThrow(/permission denied/);

      vi.stubEnv('INBOX_CLOSE_TOOLS_ENABLED', '');
      for (const off of [await reasons(), await addReason('Off'), await sort([id]), await change(id, { name: 'Off' })]) expect(off).toMatchObject({ status: 404, body: { code: 'not_available' } });
    });

    it('holds 20 active reasons, also for two admins at once and for one brought back', async () => {
      const old = await newReason();
      await change(old, { archived: true });
      for (let i = 0; i < 19; i++) expect((await addReason(`Limit ${i}`)).status).toBe(201);
      const both = await Promise.all([addReason('Limit x'), addReason('Limit y', a.users.admin)]);
      expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(both.find((r) => r.status === 409)!.body.code).toBe('limit');
      expect((await change(old, { archived: false })).body.code).toBe('limit');
    });
  });

  describe('settings', () => {
    it('compulsory needs an active reason, and the last one cannot be archived meanwhile', async () => {
      expect(await saveSettings({ close_reason_mode: 'compulsory' })).toMatchObject({ status: 400, body: { code: 'close_reason_needed' } });
      expect((await saveSettings({ close_reason_mode: 'sometimes' })).body.code).toBe('invalid_close_reason_mode');
      const id = await compulsory();
      expect((await reasons(viewer)).body.mode).toBe('compulsory');
      expect(await change(id, { archived: true })).toMatchObject({ status: 409, body: { code: 'last_reason' } });
      await saveSettings({ close_reason_mode: 'ask' });
      expect((await change(id, { archived: true })).status).toBe(200);
      // Archiving the last reason and making one compulsory at the same moment: only one of them can win.
      const last = await newReason();
      const [archived, saved] = await Promise.all([change(last, { archived: true }), saveSettings({ close_reason_mode: 'compulsory' })]);
      expect([archived.status === 200, saved.status === 200].filter(Boolean)).toHaveLength(1);
    });

    it('keeps minutes and hours together, and an older screen that changes the hours clears the minutes', async () => {
      const time = async (patch: Record<string, unknown>) => {
        const { status, body } = await saveSettings(patch);
        return status === 200 ? [body.settings.auto_resolve_after_minutes, body.settings.auto_resolve_after_hours] : body.code;
      };
      expect((await settings()).settings).toMatchObject({ auto_resolve_after_minutes: null, close_reason_mode: 'off' });
      expect(await time({ auto_resolve_after_minutes: 10 })).toEqual([10, 1]);
      expect(await time({ auto_resolve_after_minutes: 61, auto_resolve_after_hours: 1 })).toEqual([61, 2]);
      expect(await time({ auto_resolve_after_minutes: 43_200 })).toEqual([43_200, 720]);
      for (const bad of [9, 43_201, 10.5, '30', true]) expect(await time({ auto_resolve_after_minutes: bad })).toBe('invalid_auto_resolve_minutes');
      // Older screens: without the minutes, or sending back what they read.
      await time({ auto_resolve_after_minutes: 90 });
      expect(await time({ auto_resolve_after_hours: 2, away_message: 'x' })).toEqual([90, 2]);
      expect(await time({ auto_resolve_after_hours: 3 })).toEqual([null, 3]);
      await time({ auto_resolve_after_minutes: 90 });
      expect(await time({ auto_resolve_after_minutes: 90, auto_resolve_after_hours: 5 })).toEqual([null, 5]);
      await time({ auto_resolve_after_minutes: 90 });
      expect(await time({ auto_resolve_after_minutes: null, auto_resolve_after_hours: null })).toEqual([null, null]);
    });

    it('switched off: the answers are as before, nothing new is stored, and changed hours still clear the minutes', async () => {
      await newReason();
      await saveSettings({ auto_resolve_after_minutes: 30, close_reason_mode: 'ask' });
      vi.stubEnv('INBOX_CLOSE_TOOLS_ENABLED', '');
      const off = await settings();
      expect(off).not.toHaveProperty('close_tools_available');
      expect(Object.keys(off.settings).filter((key) => /minutes$|close/.test(key)).sort()).toEqual(['agent_reply_pause_minutes', 'handoff_reminder_minutes', 'sla_first_response_minutes']);
      await saveSettings({ auto_resolve_after_hours: 1, auto_resolve_after_minutes: 99, close_reason_mode: 'off' });
      const stored = async () => (await q('SELECT auto_resolve_after_minutes AS m, auto_resolve_after_hours AS h, close_reason_mode AS mode FROM workspace_inbox_settings WHERE account_id=$1', [a.accountId])).rows[0];
      expect(await stored()).toEqual({ m: 30, h: 1, mode: 'ask' });
      await saveSettings({ auto_resolve_after_hours: 4 });
      expect(await stored()).toEqual({ m: null, h: 4, mode: 'ask' });
    });
  });

  describe('closing quiet chats', () => {
    it('closes after the minutes, not while the customer waits, a flow runs or a scheduled reply waits, and without a reason', async () => {
      await compulsory();
      await saveSettings({ auto_resolve_after_minutes: 10 });
      const quiet = await chat(11), fresh = await chat(8), waiting = await chat(30, 'customer'), planned = await chat(30), sending = await chat(30), cancelled = await chat(30), flow = await chat(30);
      const plan = (id: string, status: string) => q(`INSERT INTO scheduled_replies(account_id,conversation_id,channel,created_by_user_id,content,send_at,status,claimed_at)
        VALUES($1,$2,'whatsapp',$3,'later',now()+interval '1 hour',$4,CASE WHEN $4='sending' THEN now() END)`, [a.accountId, id, agent.userId, status]);
      await plan(planned, 'pending');
      await plan(sending, 'sending');
      await plan(cancelled, 'cancelled');
      await q(`INSERT INTO flow_runs(account_id,user_id,flow_id,contact_id,conversation_id,status) SELECT $1,$2,$3,contact_id,id,'active' FROM conversations WHERE id=$4`,
        [a.accountId, owner.userId, a.ids.flows, flow]);
      await runAutoResolve(a.accountId);
      expect(await row(quiet)).toEqual({ status: 'closed', reason: null, by: null });
      expect((await row(cancelled)).status).toBe('closed');
      for (const id of [fresh, waiting, planned, sending, flow]) expect((await row(id)).status, id).toBe('open');
    });

    it('leaves a chat open that was reopened after its last message, until it was quiet again for that long', async () => {
      await saveSettings({ auto_resolve_after_minutes: 10 });
      const reopened = await chat(30), before = await chat(30);
      for (const id of [reopened, before]) {
        await resolve(id);
        await plain(id, { status: 'open' });
      }
      await q("UPDATE conversations SET reopened_at=now()-interval '11 minutes' WHERE id=$1", [before]);
      await runAutoResolve(a.accountId);
      expect([(await row(reopened)).status, (await row(before)).status]).toEqual(['open', 'closed']);
      // Switched off, a reopening counts for nothing, as before.
      vi.stubEnv('INBOX_CLOSE_TOOLS_ENABLED', '');
      const old = await chat(61);
      await q("UPDATE conversations SET status='closed' WHERE id=$1", [old]);
      await q("UPDATE conversations SET status='open' WHERE id=$1", [old]);
      await runAutoResolve(a.accountId);
      expect((await row(old)).status).toBe('closed');
    });

    it('minutes that no longer fit the hours are left alone: an older release changed only the hours', async () => {
      await saveSettings({ auto_resolve_after_minutes: 10 });
      const id = await chat(61);
      await q('UPDATE workspace_inbox_settings SET auto_resolve_after_hours=3 WHERE account_id=$1', [a.accountId]);
      expect((await settings()).settings).toMatchObject({ auto_resolve_after_minutes: null, auto_resolve_after_hours: 3 });
      await runAutoResolve(a.accountId);
      expect((await row(id)).status).toBe('open');
      await q('UPDATE workspace_inbox_settings SET auto_resolve_after_hours=NULL WHERE account_id=$1', [a.accountId]);
      await runAutoResolve(a.accountId);
      expect((await row(id)).status).toBe('open');
      // A save that changes neither does not bring the old minutes back; the same minutes chosen again do count.
      await saveSettings({ auto_resolve_after_hours: null, away_message: 'x' });
      expect((await settings()).settings).toMatchObject({ auto_resolve_after_minutes: null, auto_resolve_after_hours: null });
      expect((await saveSettings({ auto_resolve_after_minutes: 10 })).body.settings).toMatchObject({ auto_resolve_after_minutes: 10, auto_resolve_after_hours: 1 });
      await runAutoResolve(a.accountId);
      expect((await row(id)).status).toBe('closed');
    });

    it('switched off, the hours count and a scheduled reply holds nothing back', async () => {
      await saveSettings({ auto_resolve_after_minutes: 10 });
      vi.stubEnv('INBOX_CLOSE_TOOLS_ENABLED', '');
      const minutes = await chat(30), hours = await chat(61);
      await q("INSERT INTO scheduled_replies(account_id,conversation_id,channel,created_by_user_id,content,send_at) VALUES($1,$2,'whatsapp',$3,'later',now()+interval '1 hour')", [a.accountId, hours, agent.userId]);
      await runAutoResolve(a.accountId);
      expect([(await row(minutes)).status, (await row(hours)).status]).toEqual(['open', 'closed']);
    });
  });

  describe('a compulsory reason', () => {
    it('resolve route: refused without one, closed with one, and shown in the history after a reopen', async () => {
      const reason = await compulsory();
      const id = await chat();
      for (const body of [undefined, {}, { close_reason_id: null }]) expect(await resolve(id, body)).toEqual({ status: 409, body: { error: 'close_reason_required', code: 'close_reason_required' } });
      expect(await row(id)).toMatchObject({ status: 'open', reason: null });
      expect(await history(id)).toEqual([]);
      expect((await resolve(id, { close_reason_id: reason }, viewer)).status).toBe(403);
      expect(await resolve(id, { close_reason_id: reason })).toMatchObject({ status: 200, body: { status: 'closed', changed: true, handed_back: false } });
      expect(await row(id)).toEqual({ status: 'closed', reason, by: agent.userId });
      const name = (await reasons()).body.reasons.find((r: { id: string }) => r.id === reason).name;
      expect(await history(id)).toEqual([expect.objectContaining({ kind: 'resolved', close_reason: { id: reason, name } })]);

      expect((await plain(id, { status: 'open' })).status).toBe(200);
      expect(await row(id)).toEqual({ status: 'open', reason: null, by: null });
      const after = await history(id);
      expect(after.map((e) => [e.kind, e.close_reason?.id])).toEqual([['reopened', undefined], ['resolved', reason]]);
    });

    it('refuses an unknown, malformed, archived or foreign reason on both routes', async () => {
      await compulsory();
      const archived = await newReason();
      await change(archived, { archived: true });
      const foreign = (await q("INSERT INTO conversation_close_reasons(account_id,name) VALUES($1,'Foreign') RETURNING id::text", [pair.b.accountId])).rows[0].id;
      const id = await chat();
      for (const value of [randomUUID(), archived, foreign]) {
        expect(await resolve(id, { close_reason_id: value })).toEqual({ status: 400, body: { error: 'invalid_close_reason', code: 'invalid_close_reason' } });
        expect(await bulk([id], { close_reason_id: value })).toEqual({ status: 400, body: { error: 'invalid_close_reason', code: 'invalid_close_reason' } });
      }
      for (const value of ['x', 5, {}, '']) expect((await resolve(id, { close_reason_id: value })).body.code).toBe('invalid_close_reason');
      expect((await bulk([id], { close_reason_id: 'x' })).body.code).toBe('invalid_request');
      expect((await row(id)).status).toBe('open');
      // Another workspace's chat stays unknown, and the key refuses a foreign reason whatever the code does.
      expect((await resolve(pair.b.conversationId, { close_reason_id: archived })).status).toBeGreaterThanOrEqual(400);
      await expect(q("UPDATE conversations SET status='closed', close_reason_id=$2 WHERE id=$1", [id, foreign])).rejects.toThrow(/conversations_close_reason_fkey/);
    });

    it('bulk: nothing closes without one, one reason counts for all, closed chats are left alone', async () => {
      const reason = await compulsory();
      const ids = [await chat(), await chat()], done = await chat();
      await resolve(done, { close_reason_id: reason });
      expect(await bulk([done, ...ids])).toEqual({ status: 409, body: { error: 'close_reason_required', code: 'close_reason_required' } });
      for (const id of ids) expect((await row(id)).status).toBe('open');
      const other = await newReason();
      expect(await bulk([done, ...ids], { close_reason_id: other })).toEqual({ status: 200, body: { matched: 3, changed: 2, refusedIds: [] } });
      for (const id of ids) expect(await row(id)).toMatchObject({ status: 'closed', reason: other });
      expect((await row(done)).reason).toBe(reason);
      // Already closed: nothing to ask for.
      expect(await bulk([done])).toMatchObject({ status: 200, body: { changed: 0 } });
      expect(await resolve(done)).toMatchObject({ status: 200, body: { changed: false } });
      const { rows: [audit] } = await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='inbox.bulk_resolve' ORDER BY created_at DESC OFFSET 1 LIMIT 1", [a.accountId]);
      expect(audit.metadata).toMatchObject({ changed: 2, close_reason_id: other });
      expect((await bulk(ids, {}, viewer)).status).toBe(403);
    });

    it('plain save: refused as an update, an insert and an upsert, and it cannot carry or read a reason', async () => {
      const reason = await compulsory();
      const id = await chat();
      expect(await plain(id, { status: 'closed' })).toEqual({ status: 409, body: { data: null, error: { message: 'Choose a closing reason', code: 'close_reason_required' } } });
      expect((await row(id)).status).toBe('open');
      expect((await plain(id, { status: 'closed', close_reason_id: reason })).status).toBeGreaterThanOrEqual(400);
      expect((await plain(id, { status: 'closed' }, viewer)).status).toBeGreaterThanOrEqual(400);
      // Two contacts without a chat, so only the missing reason can refuse them.
      const lonely = async () => (await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id::text', [a.accountId, owner.userId, `96${String(Date.now()).slice(-6)}${1000 + ++n}`, 'No chat'])).rows[0].id as string;
      const contacts = [await lonely(), await lonely()];
      const write = (operation: 'insert' | 'upsert', values: Row) => executeQuery({ resource: 'conversations', operation, values, filters: [] } as QuerySpec, agent.context, true);
      for (const result of [await write('upsert', { contact_id: contacts[0], status: 'closed' }), await write('insert', { contact_id: contacts[1], status: 'closed' })])
        expect(result.error).toMatchObject({ code: 'close_reason_required' });
      expect((await q('SELECT 1 FROM conversations WHERE contact_id=ANY($1::uuid[])', [contacts])).rowCount).toBe(0);
      expect((await row(id)).status).toBe('open');
      const read = await executeQuery({ resource: 'conversations', operation: 'select', projection: '*', filters: [{ field: 'id', op: 'eq', value: id }] } as QuerySpec, agent.context, true);
      expect(read.data).toEqual([expect.not.objectContaining({ close_reason_id: null })]);
      expect((await executeQuery({ resource: 'conversations', operation: 'select', projection: 'id,close_reason_id', filters: [] } as QuerySpec, agent.context, true)).error).not.toBeNull();
      // Everything else still saves, and a chat somebody closed first is no error.
      expect((await plain(id, { status: 'pending' })).status).toBe(200);
      await resolve(id, { close_reason_id: reason });
      expect((await plain(id, { status: 'closed' })).status).toBe(200);
      expect((await row(id)).reason).toBe(reason);
    });

    it('is not asked of block, a rule, a flow or the worker', async () => {
      await compulsory();
      const blocked = await chat(), rule = await chat(), flow = await chat();
      await q('UPDATE contacts SET blocked_at=now() WHERE id=(SELECT contact_id FROM conversations WHERE id=$1)', [blocked]);
      expect((await plain(blocked, { status: 'closed' })).status).toBe(200);
      expect(await row(blocked)).toMatchObject({ status: 'closed', reason: null });

      const automation = (await q(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active) VALUES($1,$2,'Close','keyword_match','{"keywords":["bye"]}',true) RETURNING id::text`,
        [a.accountId, owner.userId])).rows[0].id;
      await q("INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'close_conversation','{}',0)", [a.accountId, automation]);
      const contactOf = async (id: string) => (await q('SELECT contact_id::text AS id FROM conversations WHERE id=$1', [id])).rows[0].id as string;
      const contactId = await contactOf(rule);
      const ran = await withJobScope({ accountId: a.accountId, role: 'owner' }, () =>
        runAutomationById({ automationId: automation, accountId: a.accountId, contactId, context: { conversation_id: rule } }));
      expect([ran, (await q('SELECT status, error_message, steps_executed FROM automation_logs WHERE automation_id=$1', [automation])).rows]).toMatchObject([{ outcome: 'started' }, [{ status: 'success' }]]);
      expect(await row(rule)).toMatchObject({ status: 'closed', reason: null });

      const run = (await q("INSERT INTO flow_runs(account_id,user_id,flow_id,contact_id,conversation_id,status) VALUES($1,$2,$3,$4,$5,'active') RETURNING *",
        [a.accountId, owner.userId, a.ids.flows, await contactOf(flow), flow])).rows[0];
      expect(await runActions({ db: databaseAdmin(), run: { ...run, vars: run.vars ?? {} }, nodeKey: 'close', channel: 'whatsapp', flowName: 'Close', interpolate: async (text) => text },
        [{ type: 'set_conversation_status', status: 'closed' }])).toMatchObject({ skipped: [], ran: ['set_conversation_status'] });
      expect(await row(flow)).toMatchObject({ status: 'closed', reason: null });
    });

    it('two members at once: the first reason stays, and nobody can change it afterwards', async () => {
      const reason = await compulsory(), other = await newReason();
      const id = await chat();
      const both = await Promise.all([resolve(id, { close_reason_id: reason }), resolve(id, { close_reason_id: other }, a.users.admin)]);
      expect(both.map((r) => [r.status, r.body.changed]).sort()).toEqual([[200, false], [200, true]]);
      const kept = both[0].body.changed ? reason : other;
      expect((await row(id)).reason).toBe(kept);
      expect((await history(id)).filter((e) => e.kind === 'resolved').map((e) => e.close_reason?.id)).toEqual([kept]);
      await withTenant(agent.context, (tx) => tx.$executeRaw`UPDATE conversations SET close_reason_id=${kept === reason ? other : reason}::uuid WHERE id=${id}::uuid`);
      expect((await row(id)).reason).toBe(kept);
    });

    it('asked only: all three ways also close without one', async () => {
      const reason = await newReason();
      await saveSettings({ close_reason_mode: 'ask' });
      const [one, two, three, four] = [await chat(), await chat(), await chat(), await chat()];
      expect((await resolve(one)).status).toBe(200);
      expect((await bulk([two])).status).toBe(200);
      expect((await plain(three, { status: 'closed' })).status).toBe(200);
      for (const id of [one, two, three]) expect(await row(id)).toMatchObject({ status: 'closed', reason: null });
      await resolve(four, { close_reason_id: reason });
      expect((await row(four)).reason).toBe(reason);
    });
  });

  it('switched off: closing, history and the list are as before, whatever the workspace stored', async () => {
    const reason = await compulsory();
    const id = await chat();
    await resolve(id, { close_reason_id: reason });
    const features = async () => (await listInboxConversations(agent.context as Parameters<typeof listInboxConversations>[0], parseListQuery(new URLSearchParams()))).features;
    expect(await features()).toMatchObject({ resolve_actions: true, close_reasons: true });
    vi.stubEnv('INBOX_CLOSE_TOOLS_ENABLED', '');
    expect(await features()).toBeUndefined();
    expect((await history(id)).every((event) => !('close_reason' in event))).toBe(true);
    const one = await chat(), two = await chat();
    expect(await resolve(one, { close_reason_id: reason })).toMatchObject({ status: 404, body: { code: 'not_available' } });
    vi.stubEnv('RESOLVE_HANDBACK_ENABLED', 'true');
    expect((await resolve(one, { close_reason_id: reason })).status).toBe(200);
    expect(await row(one)).toMatchObject({ status: 'closed', reason: null });
    expect((await bulk([two], { close_reason_id: reason })).body.code).toBe('invalid_request');
    expect((await plain(two, { status: 'closed' })).status).toBe(200);
  });

  it('is part of the workspace export', () => {
    expect(EXPORT_DOMAINS.filter((domain) => domain.table === 'conversation_close_reasons')).toEqual([
      { file: 'conversation_close_reasons', table: 'conversation_close_reasons', key: ['id'], skipWhenEmpty: true }]);
  });
});
