// v3.2-a custom roles through the real session, routes and row rules. The tests give roles as the
// identity role does; the role routes are in custom-role-routes.integration.test.ts.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getAuthPrisma, getPlatformPrisma, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encodeQuery } from '@/lib/data/transport';
import type { QuerySpec } from '@/lib/data/types';
import { encodeEventCursor } from '@/lib/realtime/cursor';
import {
  apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { platformClearCustomRole } from '@/lib/platform/db';
import { memberAreaRole, standingRole, type CustomBaseRole, type CustomRole } from './custom-roles';
import { can } from './permissions';
import { setRouteHeader } from './route-header';
import { clearSessionCacheForTests, forgetCachedSessions } from './session-cache';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

type Handler = (request: Request, context: { params: Promise<never> }) => Promise<Response> | Response;

describe.skipIf(!fixtureDatabaseUrls())('custom roles on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let member: FixtureUser;
  const q = (sql: string, values: unknown[] = []) => fixtureOwnerPool().query(sql, values);

  /** Gives `member` (of workspace A) this role, as saving and assigning one will. */
  async function give(baseRole: CustomBaseRole, access: CustomRole['access'], restricted: string[] = [], user = member) {
    const [role] = await getAuthPrisma().$queryRaw<{ id: string }[]>`INSERT INTO account_roles(account_id,name,base_role,access,restricted_permissions)
      VALUES(${pair.a.accountId}::uuid,${`Role ${randomUUID().slice(0, 8)}`},${baseRole},${JSON.stringify(access)}::jsonb,${restricted}) RETURNING id::text AS id`;
    await getAuthPrisma().$executeRaw`UPDATE account_memberships SET role=${standingRole({ baseRole, access })},custom_role_id=${role.id}::uuid
      WHERE account_id=${pair.a.accountId}::uuid AND user_id=${user.userId}::uuid`;
    clearSessionCacheForTests();
    return role.id;
  }
  /** Calls a handler as the browser does: through the proxy's header. */
  async function call(handler: unknown, user: FixtureUser, method: string, url: string, params = {}, body?: unknown) {
    const request = await signedRequest(user, method, url, body);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    return callRoute(handler as never, request, params);
  }
  async function crm(user: FixtureUser, spec: Partial<QuerySpec> & { resource: string }) {
    const { GET, POST, PATCH, DELETE } = await import('@/app/api/crm/[resource]/route');
    const { url, init } = encodeQuery({ operation: 'select', filters: [], ...spec });
    const handler = { GET, POST, PATCH, DELETE }[init.method as 'GET'];
    const response = await call(handler, user, init.method!, url, { resource: spec.resource.replaceAll('_', '-') }, init.body ? JSON.parse(init.body as string) : undefined);
    return { status: response.status, body: await response.json() };
  }

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'custom-roles' });
    member = pair.a.users.agent;
  }, 120_000);
  beforeEach(async () => {
    await q("UPDATE account_memberships SET custom_role_id=NULL,role='agent',mask_phone_numbers=false WHERE account_id=$1 AND user_id=$2", [pair.a.accountId, member.userId]);
    await q('DELETE FROM account_roles WHERE account_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
    await q('DELETE FROM role_permission_restrictions WHERE account_id=$1', [pair.a.accountId]);
    clearSessionCacheForTests();
  });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('refuses an area at none, reads at View, writes at Use, and keeps admin routes for Manage', async () => {
    await give('admin', { deals: 'none', contacts: 'viewer', chats: 'agent' });
    expect((await crm(member, { resource: 'deals' })).status).toBe(403);
    const { GET: deal } = await import('@/app/api/deals/[id]/route');
    expect((await call(deal, member, 'GET', `/api/deals/${pair.a.ids.deals}`, { id: pair.a.ids.deals })).status).toBe(403);

    const read = await crm(member, { resource: 'contacts', projection: 'id' });
    expect(read).toMatchObject({ status: 200, body: { data: [{ id: pair.a.contactId }] } });
    const note = { resource: 'contact_notes', operation: 'insert' as const, values: { contact_id: pair.a.contactId, note_text: 'by hand' } };
    expect((await crm(member, note)).status).toBe(403);

    await give('admin', { contacts: 'agent' });
    expect((await crm(member, note)).status).toBe(200);
    const { GET: duplicates } = await import('@/app/api/contacts/duplicates/route');
    expect((await call(duplicates, member, 'GET', '/api/contacts/duplicates')).status).toBe(403);
    await give('admin', { contacts: 'admin' });
    expect((await call(duplicates, member, 'GET', '/api/contacts/duplicates')).status).toBe(200);
    // Manage everywhere is still no workspace administration.
    const { POST: team } = await import('@/app/api/teams/route');
    expect((await call(team, member, 'POST', '/api/teams', {}, { name: 'New' })).status).toBe(403);
  });

  it('never clears or deletes a chat, also with Manage in chats (A01 225)', async () => {
    vi.stubEnv('INBOX_CHAT_DELETE_ENABLED', 'true');
    try {
      const { POST } = await import('@/app/api/conversations/[id]/erase/route');
      const id = pair.a.conversationId;
      const erase = async (user: FixtureUser) => (await call(POST, user, 'POST', `/api/conversations/${id}/erase`, { id }, { action: 'clear' })).status;
      for (const base of ['admin', 'agent'] as const) {
        await give(base, { chats: 'admin', contacts: 'admin' });
        expect(await erase(member)).toBe(403);
      }
      expect((await q("SELECT 1 FROM jobs WHERE tenant_id=$1 AND type='inbox.chat_delete'", [pair.a.accountId])).rowCount).toBe(0);
      expect(await erase(pair.a.users.admin)).toBe(202);
    } finally {
      vi.unstubAllEnvs();
      await q("DELETE FROM jobs WHERE tenant_id=$1 AND type='inbox.chat_delete'", [pair.a.accountId]);
    }
  });

  it('never goes above the base role, and leaves the other members alone', async () => {
    await give('agent', { contacts: 'admin' });
    const { GET: duplicates } = await import('@/app/api/contacts/duplicates/route');
    expect((await call(duplicates, member, 'GET', '/api/contacts/duplicates')).status).toBe(403);
    expect((await call(duplicates, pair.a.users.admin, 'GET', '/api/contacts/duplicates')).status).toBe(200);
    expect((await crm(pair.a.users.viewer, { resource: 'deals' })).status).toBe(200);
  });

  it('refuses without the proxy\'s header, and with a made-up one', async () => {
    await give('admin', { deals: 'admin' });
    const { GET: deal } = await import('@/app/api/deals/[id]/route');
    const params = { id: pair.a.ids.deals }, path = `/api/deals/${params.id}`;
    expect((await call(deal, member, 'GET', path, params)).status).toBe(200);
    for (const headers of [{}, { 'x-bodhinox-route': path }, { 'x-bodhinox-route': `${'a'.repeat(64)}.${path}` }] as Record<string, string>[])
      expect((await callRoute(deal, await signedRequest(member, 'GET', path, undefined, { headers }), params)).status).toBe(403);
  });

  it('checks a nested table in its own area, and shows its chats at the chats level', async () => {
    const nested = { resource: 'contacts', projection: 'id,conversations(id)' };
    await give('admin', { contacts: 'admin', chats: 'none' });
    expect(await crm(member, nested)).toMatchObject({ status: 403, body: { data: null } });
    expect((await crm(member, { resource: 'deals', projection: 'id,contacts(name)', filters: [{ field: 'contacts.name', op: 'ilike', value: '%' }] })).status).toBe(200);
    await give('admin', { deals: 'admin', contacts: 'none' });
    expect((await crm(member, { resource: 'deals', projection: 'id', filters: [{ field: 'contacts.name', op: 'ilike', value: '%' }] })).status).toBe(403);
    expect((await crm(member, { resource: 'deals', projection: 'id' })).status).toBe(200);

    // An agent under "assigned or team" sees no chat of another member, also below a table they manage.
    await q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')
      ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'`, [pair.a.accountId]);
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [pair.a.conversationId, pair.a.users.admin.userId]);
    try {
      await give('admin', { contacts: 'admin', chats: 'agent' });
      expect((await crm(member, nested)).body.data).toEqual([{ id: pair.a.contactId, conversations: [] }]);
      await give('admin', { contacts: 'agent', chats: 'admin' });
      expect((await crm(member, nested)).body.data).toEqual([{ id: pair.a.contactId, conversations: [{ id: pair.a.conversationId }] }]);
    } finally {
      await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [pair.a.accountId]);
      await q('UPDATE conversations SET assigned_agent_id=NULL WHERE id=$1', [pair.a.conversationId]);
    }
  });

  it('hides the flow runs of chats the member may not see', async () => {
    const run = { resource: 'flow_runs', projection: 'id', filters: [{ field: 'id', op: 'eq' as const, value: pair.a.ids.flow_runs }] };
    await give('admin', { automation: 'admin', chats: 'viewer' });
    expect((await crm(member, run)).body.data).toHaveLength(1);
    await give('admin', { automation: 'admin', chats: 'none' });
    expect(await crm(member, run)).toMatchObject({ status: 200, body: { data: [] } });
  });

  it('masks the numbers of a masked member also where the role is admin', async () => {
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, member.userId]);
    const [{ phone }] = (await q('SELECT phone FROM contacts WHERE id=$1', [pair.a.contactId])).rows;
    for (const access of [{ contacts: 'admin' }, { deals: 'admin', contacts: 'viewer' }] as CustomRole['access'][]) {
      await give('admin', access);
      const answer = await crm(member, { resource: 'deals', projection: 'id,contacts(phone)' });
      expect(answer.status).toBe(200);
      expect(JSON.stringify(answer.body)).not.toContain(phone);
      expect(JSON.stringify((await crm(member, { resource: 'contacts', projection: 'phone' })).body)).not.toContain(phone);
    }
  });

  it('leaves the tables of closed areas out of the live updates', async () => {
    await give('admin', { chats: 'agent', deals: 'none' });
    const { GET } = await import('@/app/api/events/route');
    const at = new Date(Date.now() - 1000).toISOString();
    const id = { deals: randomUUID(), contacts: randomUUID() };
    for (const table of ['deals', 'contacts'] as const)
      await q(`INSERT INTO outbox_events(account_id,event_type,payload,created_at) VALUES($1,$2,$3,$4)`,
        [pair.a.accountId, `${table}.UPDATE`, JSON.stringify({ table, eventType: 'UPDATE', new: { id: id[table] }, old: {} }), at]);
    const cursor = encodeEventCursor({ at: new Date(Date.now() - 10_000).toISOString(), id: '00000000-0000-0000-0000-000000000000' });
    const abort = new AbortController();
    const signed = await signedRequest(member, 'GET', `/api/events?tables=deals,contacts,notifications&cursor=${cursor}`);
    const response = await callRoute(() => GET(new Request(signed, { signal: abort.signal })), signed);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    let output = '';
    try {
      for (let i = 0; i < 5 && !output.includes(id.contacts); i++) {
        const item = await Promise.race([reader.read(), new Promise<{ done: true; value?: undefined }>((r) => setTimeout(() => r({ done: true }), 3000))]);
        if (item.done) break;
        output += new TextDecoder().decode(item.value);
      }
    } finally {
      abort.abort();
      await reader.cancel().catch(() => undefined);
    }
    expect(output).toContain(id.contacts);
    expect(output).not.toContain(id.deals);
  });

  it('gives the header search and the phone app only the open areas', async () => {
    const { GET: search } = await import('@/app/api/search/route');
    const { GET: phone } = await import('@/app/api/account/mobile-config/route');
    const found = async () => (await call(search, member, 'GET', '/api/search?q=custom-roles')).json();
    const features = async () => (await (await call(phone, member, 'GET', '/api/account/mobile-config')).json()).features;
    await give('admin', { contacts: 'viewer', campaigns: 'none', billing: 'admin', chats: 'viewer' });
    expect((await found()).contacts).toHaveLength(1);
    expect(await features()).toMatchObject({ campaigns: false, billing_details: true, saved_replies: true, needs_review: false, import_contacts: false, segments: true });
    await give('agent', { contacts: 'none', campaigns: 'agent' });
    expect((await found()).contacts).toEqual([]);
    expect(await features()).toMatchObject({ campaigns: true, billing_details: false, segments: false, profile: true });
  });

  it('applies the role\'s own list and the base role\'s restrictions to can()', async () => {
    const ask = (role: 'admin' | 'agent', permission: Parameters<typeof can>[2], userId = member.userId) =>
      withTenant({ accountId: pair.a.accountId, userId, role }, (tx) => can(tx, { accountId: pair.a.accountId, role }, permission));
    const restrict = (role: string, permission: string) => q('INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,$2,$3)', [pair.a.accountId, role, permission]);
    await give('admin', { campaigns: 'agent' }, ['ai.assist']);
    expect(await ask('agent', 'ai.assist')).toBe(false);
    expect(await ask('agent', 'campaigns.send')).toBe(true);
    await restrict('agent', 'campaigns.send');
    // The base role is admin: the agents' restriction is not this member's, but it is every plain agent's.
    expect(await ask('agent', 'campaigns.send')).toBe(true);
    expect(await ask('agent', 'campaigns.send', pair.a.users.viewer.userId)).toBe(false);
    await restrict('admin', 'campaigns.send');
    expect(await ask('agent', 'campaigns.send')).toBe(false);
    // In a job there is no signed-in member: the stored one is named.
    const job = (memberId?: string) => withTenant({ accountId: pair.a.accountId, role: 'owner' },
      (tx) => can(tx, { accountId: pair.a.accountId, role: 'agent', memberId }, 'ai.assist'), getWorkerPrisma());
    expect(await job(member.userId)).toBe(false);
    expect(await job()).toBe(true);
  });

  it('needs the feature of the screen where only the level was asked before; a plain member is not asked (v3.2-b)', async () => {
    for (const [name, value] of [['SMS_ENABLED', 'true'], ['SMS_CAMPAIGNS_ENABLED', 'true'], ['GOOGLE_CALENDAR_ENABLED', 'true'], ['GOOGLE_CALENDAR_CLIENT_ID', 'client'], ['GOOGLE_CALENDAR_CLIENT_SECRET', 'test-only-secret']]) vi.stubEnv(name, value);
    try {
      const id = randomUUID();
      const { POST: apiCampaign } = await import('@/app/api/broadcasts/api-campaigns/route');
      const { POST: test } = await import('@/app/api/broadcasts/test/route');
      const { POST: assistant } = await import('@/app/api/ai/campaign-assistant/route');
      const { POST: smsCampaign } = await import('@/app/api/broadcasts/sms/route');
      const { POST: smsEstimate } = await import('@/app/api/broadcasts/sms/estimate/route');
      const { POST: email } = await import('@/app/api/commerce/email-campaigns/[id]/send/route');
      const { POST: connect } = await import('@/app/api/integrations/google-calendar/connect/route');
      const { GET: answer } = await import('@/app/api/integrations/google-calendar/callback/route');
      const { DELETE: disconnect } = await import('@/app/api/integrations/google-calendar/route');
      const campaigns = async () => [
        (await call(apiCampaign, member, 'POST', '/api/broadcasts/api-campaigns', {}, {})).status === 403,
        (await call(test, member, 'POST', '/api/broadcasts/test', {}, {})).status === 403,
        (await call(assistant, member, 'POST', '/api/ai/campaign-assistant', {}, {})).status === 403,
      ];
      // SMS campaigns (v2.3-b) ask everybody, a plain member too.
      const sms = async () => [
        (await call(smsCampaign, member, 'POST', '/api/broadcasts/sms', {}, {})).status === 403,
        (await call(smsEstimate, member, 'POST', '/api/broadcasts/sms/estimate', {}, {})).status === 403,
      ];
      const calendar = async () => [
        (await call(connect, member, 'POST', '/api/integrations/google-calendar/connect', {}, {})).status === 403,
        (await call(answer, member, 'GET', '/api/integrations/google-calendar/callback?error=access_denied')).headers.get('location')!.includes('google_calendar=forbidden'),
      ];
      const mail = async (user = member) => (await call(email, user, 'POST', `/api/commerce/email-campaigns/${id}/send`, { id }, {})).status === 403;

      await give('admin', { campaigns: 'admin', appointments: 'admin', shop: 'admin' }, ['campaigns.send', 'appointments.manage']);
      expect([await campaigns(), await calendar(), await mail()]).toEqual([[true, true, true], [true, true], true]);
      expect(await sms()).toEqual([true, true]);
      // Their own connection can always be removed.
      expect((await call(disconnect, member, 'DELETE', '/api/integrations/google-calendar', {}, {})).status).toBe(200);
      await give('admin', { campaigns: 'admin', appointments: 'admin', shop: 'admin' });
      expect([await campaigns(), await calendar(), await mail()]).toEqual([[false, false, false], [false, false], false]);
      expect(await sms()).toEqual([false, false]);

      // A plain agent or admin whose workspace took the feature away: as before.
      await q("UPDATE account_memberships SET custom_role_id=NULL,role='agent' WHERE account_id=$1 AND user_id=$2", [pair.a.accountId, member.userId]);
      for (const [role, permission] of [['agent', 'campaigns.send'], ['agent', 'appointments.manage'], ['admin', 'campaigns.send']])
        await q('INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,$2,$3)', [pair.a.accountId, role, permission]);
      clearSessionCacheForTests();
      expect([await campaigns(), await calendar(), await mail(pair.a.users.admin)]).toEqual([[false, false, false], [false, false], false]);
      expect(await sms()).toEqual([true, true]);
    } finally { vi.unstubAllEnvs(); }
  });

  it('the new tools of a chat follow the areas they reach into (v3.2-b)', async () => {
    for (const name of ['INBOX_START_AUTOMATION_ENABLED', 'INBOX_COMPOSER_TOOLS_ENABLED', 'INBOX_WHATSAPP_EXTRAS_ENABLED']) vi.stubEnv(name, 'true');
    try {
      const id = pair.a.conversationId;
      // Starting a flow, rule or sequence names and starts what is made in automation.
      const { GET: list, POST: start } = await import('@/app/api/conversations/[id]/start/route');
      const starts = async () => [
        (await call(list, member, 'GET', `/api/conversations/${id}/start`, { id })).status,
        (await call(start, member, 'POST', `/api/conversations/${id}/start`, { id }, { kind: 'flow', id: randomUUID(), request_id: randomUUID() })).status,
      ];
      for (const automation of ['none', 'viewer'] as const) {
        await give('admin', { chats: 'agent', automation });
        expect(await starts()).toEqual([403, 403]);
      }
      await give('admin', { chats: 'agent', automation: 'agent' });
      expect(await starts()).toEqual([200, 404]);
      await give('admin', { chats: 'viewer', automation: 'admin' });
      expect(await starts()).toEqual([403, 403]);

      // The template picker's own stars go with the chats, where the picker is.
      const { GET: stars } = await import('@/app/api/whatsapp/templates/state/route');
      const read = async () => (await call(stars, member, 'GET', '/api/whatsapp/templates/state')).status;
      await give('admin', { chats: 'none', templates: 'admin' });
      expect(await read()).toBe(403);
      await give('admin', { chats: 'agent', templates: 'viewer', contacts: 'none' });
      expect(await read()).toBe(200);

      // Without contacts, a saved contact's number is not shared; a typed card is.
      const { extraSendParams } = await import('@/lib/whatsapp/extras-send');
      const as = { accountId: pair.a.accountId, userId: member.userId, role: 'agent' as const };
      await expect(extraSendParams(as, { message_type: 'contacts', contacts: [{ contact_id: pair.a.contactId }] })).rejects.toMatchObject({ code: 'phone_masked' });
      expect((await extraSendParams(as, { message_type: 'contacts', contacts: [{ name: 'Asha', phone: '+919876543210' }] })).contactCards).toHaveLength(1);
    } finally { vi.unstubAllEnvs(); }
  });

  it('gives jobs the current role in one area', async () => {
    const roleIn = (area: 'chats' | 'reports' | 'ai', user = member.userId) => withTenant({ accountId: pair.a.accountId, role: 'owner' },
      (tx) => memberAreaRole(tx, pair.a.accountId, user, area), getWorkerPrisma());
    expect(await roleIn('reports')).toBe('agent');
    await give('admin', { reports: 'admin', chats: 'none' });
    expect([await roleIn('reports'), await roleIn('chats'), await roleIn('ai')]).toEqual(['admin', null, 'agent']);
    expect(await roleIn('chats', pair.b.users.owner.userId)).toBeNull();
  });

  it('opens the media library with any area that uses it, never with another one, and never another workspace\'s', async () => {
    const list = await import('@/app/api/media/library/route');
    const { DELETE } = await import('@/app/api/media/library/[id]/route');
    const add = async (accountId: string, folder: string, inLibrary: boolean) => (await q(`INSERT INTO media_objects(account_id,uploaded_by,bucket,object_key,content_type,byte_size,in_library)
      VALUES($1,$2,'chat-media',$3,'image/png',1,$4) RETURNING id::text AS id`, [accountId, pair.a.users.admin.userId, `account-${accountId}/${folder}/${randomUUID()}.png`, inLibrary])).rows[0].id as string;
    const own = await add(pair.a.accountId, 'library', true), foreign = await add(pair.b.accountId, 'library', true);
    await add(pair.a.accountId, 'inbound', false);
    await add(pair.a.accountId, 'uploads', false);
    const url = '/api/media/library', drop = (id: string) => call(DELETE, member, 'DELETE', `${url}/${id}`, { id });
    const read = () => call(list.GET, member, 'GET', url), post = async () => (await call(list.POST, member, 'POST', url, {}, {})).status;
    const none = { chats: 'none', shop: 'none', ai: 'none', channels: 'none', automation: 'none' } as const;
    try {
      // The editor of web forms picks files too: only while they are on, and only for who may save a form.
      for (const [on, level, opens] of [['', 'admin', false], ['true', 'viewer', false], ['true', 'agent', false], ['true', 'admin', true]] as const) {
        vi.stubEnv('WEB_FORMS_ENABLED', on);
        await give('admin', { ...none, automation: level });
        expect([(await read()).status, await post(), (await drop(own)).status], `${on} ${level}`).toEqual(opens ? [200, 400, 403] : [403, 403, 403]);
      }
      for (const area of ['chats', 'shop', 'ai', 'channels'] as const) {
        await give('admin', { ...none, [area]: 'viewer' });
        const page = await read();
        expect(page.status, area).toBe(200);
        // Library files only: no chat file, none a customer sent, none of another workspace.
        expect(await page.json(), area).toMatchObject({ items: [{ id: own }], can_upload: false });
        expect([await post(), (await drop(own)).status], area).toEqual([403, 403]);
        await give('admin', { ...none, [area]: 'agent' });
        expect((await (await read()).json()).can_upload, area).toBe(true);
        // Past the role check: the body is no file.
        expect(await post(), area).toBe(400);
      }
      // Manage in the shop is no admin over other members' files.
      await give('admin', { ...none, shop: 'admin' });
      expect((await drop(own)).status).toBe(403);
      expect((await drop(foreign)).status).toBe(404);
      await give('admin', { ...none, contacts: 'admin', campaigns: 'admin', settings: 'admin', reports: 'admin' });
      expect([(await read()).status, await post(), (await drop(own)).status]).toEqual([403, 403, 403]);
      await give('admin', { ...none, chats: 'admin' });
      expect((await drop(foreign)).status).toBe(404);
    } finally {
      vi.unstubAllEnvs();
      await q('DELETE FROM media_objects WHERE account_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
    }
  });

  it('closes every chat, assignment and call to a member without chats', async () => {
    const allowed = async (role: string) => (await withTenant({ accountId: pair.a.accountId, userId: member.userId, role: 'agent' }, (tx) => tx.$queryRaw<{ ok: boolean }[]>`
      SELECT member_channel_allows(${pair.a.accountId}::uuid,${member.userId}::uuid,${role},'whatsapp',${pair.a.whatsappConfigId}::uuid,NULL) AS ok`))[0].ok;
    const { callTargets } = await import('@/lib/whatsapp/calling/notify-call');
    const targets = () => withTenant({ accountId: pair.a.accountId, role: 'owner' },
      (tx) => callTargets(tx, { accountId: pair.a.accountId, configId: pair.a.whatsappConfigId, conversationId: null }), getWorkerPrisma());
    expect(await allowed('agent')).toBe(true);
    expect(await targets()).toContain(member.userId);
    await give('admin', { chats: 'agent', calls: 'none' }, ['calls.use']);
    expect(await targets()).not.toContain(member.userId);
    await give('admin', { chats: 'none', calls: 'admin', reports: 'admin' });
    expect([await allowed('agent'), await allowed('admin'), await allowed('viewer')]).toEqual([false, false, false]);
    expect(await targets()).not.toContain(member.userId);
    // Also as an admin of another area: no chat is in anything they read.
    const { conversationVisibleSql } = await import('@/lib/inbox/inbox-scope');
    const seen = await withTenant({ accountId: pair.a.accountId, userId: member.userId, role: 'admin' }, (tx) =>
      tx.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM conversations c WHERE ${conversationVisibleSql('c')}`));
    expect(seen).toEqual([]);
  });

  it('works on the next request after a role is edited', async () => {
    const id = await give('agent', { deals: 'viewer' });
    expect((await crm(member, { resource: 'deals' })).status).toBe(200);
    await getAuthPrisma().$executeRaw`UPDATE account_roles SET access='{"deals":"none"}'::jsonb WHERE id=${id}::uuid`;
    forgetCachedSessions({ accountId: pair.a.accountId });
    expect((await crm(member, { resource: 'deals' })).status).toBe(403);
  });

  it('is only ever written by the identity service, and seen only in its workspace', async () => {
    const id = await give('agent', {});
    const owner = pair.a.context;
    for (const prisma of [getPrisma(), getWorkerPrisma()]) {
      const run = (sql: string) => withTenant(owner, (tx) => tx.$executeRawUnsafe(sql), prisma);
      await expect(run(`UPDATE account_roles SET base_role='admin' WHERE id='${id}'`)).rejects.toThrow(/permission denied/);
      await expect(run(`INSERT INTO account_roles(account_id,name,base_role) VALUES('${pair.a.accountId}','x','admin')`)).rejects.toThrow(/permission denied/);
      await expect(run(`DELETE FROM account_roles WHERE id='${id}'`)).rejects.toThrow(/permission denied/);
      await expect(run(`UPDATE account_memberships SET custom_role_id=NULL WHERE account_id='${pair.a.accountId}'`)).rejects.toThrow(/permission denied/);
      const count = async (context: typeof owner) => (await withTenant(context, (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM account_roles`, prisma))[0].n;
      expect(await count(owner)).toBe(1);
      expect(await count(pair.b.context)).toBe(0);
    }
  });

  it('cannot be another workspace\'s, an owner\'s or an admin\'s, and cannot be deleted while in use', async () => {
    const id = await give('agent', {});
    const assign = (accountId: string, userId: string) => q('UPDATE account_memberships SET custom_role_id=$3 WHERE account_id=$1 AND user_id=$2', [accountId, userId, id]);
    await expect(assign(pair.b.accountId, pair.b.users.agent.userId)).rejects.toThrow(/account_memberships_custom_role_fkey/);
    await expect(assign(pair.a.accountId, pair.a.users.owner.userId)).rejects.toThrow(/account_memberships_custom_role_check/);
    await expect(assign(pair.a.accountId, pair.a.users.admin.userId)).rejects.toThrow(/account_memberships_custom_role_check/);
    await expect(q("UPDATE account_memberships SET role='admin' WHERE account_id=$1 AND user_id=$2", [pair.a.accountId, member.userId])).rejects.toThrow(/account_memberships_custom_role_check/);
    await expect(q('DELETE FROM account_roles WHERE id=$1', [id])).rejects.toThrow(/account_memberships_custom_role_fkey/);
    await expect(q("INSERT INTO account_roles(account_id,name,base_role) VALUES($1,'Owner','owner')", [pair.a.accountId])).rejects.toThrow(/base_role_check/);
    await q("INSERT INTO account_roles(account_id,name,base_role) VALUES($1,'Desk','agent')", [pair.a.accountId]);
    await expect(q("INSERT INTO account_roles(account_id,name,base_role) VALUES($1,' DESK ','viewer')", [pair.a.accountId])).rejects.toThrow(/account_roles_account_name_key/);
  });

  it('ends with a plain role and with an ownership transfer; deleting the workspace still works', async () => {
    const { executeMembershipRpc } = await import('@/lib/repositories/memberships');
    const gone = await createTenantPair({ label: 'custom-gone' });
    try {
      const { a } = gone;
      const target = a.users.agent.userId;
      const assign = async () => q(`WITH r AS (INSERT INTO account_roles(account_id,name,base_role) VALUES($1,$3,'agent') RETURNING id)
        UPDATE account_memberships SET role='viewer',custom_role_id=(SELECT id FROM r) WHERE account_id=$1 AND user_id=$2`, [a.accountId, target, randomUUID()]);
      const now = async () => (await q('SELECT role,custom_role_id FROM account_memberships WHERE account_id=$1 AND user_id=$2', [a.accountId, target])).rows[0];
      await assign();
      await executeMembershipRpc('set_member_role', { p_user_id: target, p_new_role: 'admin' }, a.context);
      expect(await now()).toEqual({ role: 'admin', custom_role_id: null });
      await assign();
      await executeMembershipRpc('transfer_account_ownership', { p_new_owner_user_id: target }, a.context);
      expect(await now()).toEqual({ role: 'owner', custom_role_id: null });
      await q(`UPDATE account_memberships SET role='agent',custom_role_id=(SELECT id FROM account_roles WHERE account_id=$1 LIMIT 1) WHERE account_id=$1 AND user_id=$2`,
        [a.accountId, a.users.viewer.userId]);
      await q('DELETE FROM accounts WHERE id=$1', [a.accountId]);
      expect((await q('SELECT 1 FROM account_roles WHERE account_id=$1', [a.accountId])).rows).toEqual([]);
    } finally {
      await cleanupTenants([gone.a.accountId, gone.b.accountId]);
    }
  });

  it('leaves API keys as they are', async () => {
    await q('UPDATE api_keys SET created_by=$2 WHERE id=$1', [pair.a.apiKeyId, member.userId]);
    await give('viewer', { contacts: 'none' });
    const { GET } = await import('@/app/api/v1/contacts/route');
    expect((await callRoute(GET as Handler as never, apiKeyRequest(pair.a.apiKey, 'GET', '/api/v1/contacts'))).status).toBe(200);
  });

  it('support can take the role away: a plain agent or viewer, which can open closed areas, written down twice', async () => {
    const id = await give('admin', { chats: 'none', billing: 'admin' });
    const clear = (userId: string, reason = 'Owner asked in writing') => getPlatformPrisma().$queryRaw<{ r: Record<string, unknown> }[]>`
      SELECT crm_platform_clear_custom_role(${pair.a.accountId}::uuid,${userId}::uuid,'support@example.invalid',${reason}) AS r`.then((rows) => rows[0].r);
    await expect(clear(member.userId, 'short')).rejects.toThrow(/reason_required/);
    await signedRequest(member, 'GET', '/api/search');
    expect(await clear(member.userId)).toEqual({ changed: true, role: 'viewer' });
    expect((await q('SELECT role,custom_role_id FROM account_memberships WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, member.userId])).rows).toEqual([{ role: 'viewer', custom_role_id: null }]);
    expect((await q('SELECT 1 FROM auth_sessions WHERE account_id=$1 AND user_id=$2 AND revoked_at IS NULL', [pair.a.accountId, member.userId])).rows).toEqual([]);
    expect((await q("SELECT metadata->>'custom_role_id' AS role FROM audit_logs WHERE account_id=$1 AND action='platform.member_custom_role_cleared'", [pair.a.accountId])).rows).toEqual([{ role: id }]);
    expect((await q("SELECT admin_email FROM platform_audit_log WHERE target_account_id=$1 AND action='member.custom_role_cleared'", [pair.a.accountId])).rows).toEqual([{ admin_email: 'support@example.invalid' }]);
    // Never above agent, but an area the role had closed (contacts at none) is open again until the owner sets a role.
    expect(await clear(member.userId)).toEqual({ changed: false });
    await q('UPDATE auth_sessions SET revoked_at=NULL WHERE user_id=$1', [member.userId]);
    const contacts = () => crm(member, { resource: 'contacts', projection: 'id' });
    await give('viewer', { chats: 'none', contacts: 'none' });
    expect((await contacts()).status).toBe(403);
    expect(await clear(member.userId)).toEqual({ changed: true, role: 'viewer' });
    await q('UPDATE auth_sessions SET revoked_at=NULL WHERE user_id=$1', [member.userId]);
    clearSessionCacheForTests();
    expect((await contacts()).status).toBe(200);
    expect(await clear(pair.b.users.agent.userId)).toMatchObject({ changed: false, code: 'not_member' });
    // The console's wrapper: gives it again, removes it once.
    await give('agent', { chats: 'agent' });
    const wrapped = (userId: string) => platformClearCustomRole({ accountId: pair.a.accountId, userId, adminEmail: 'support@example.invalid', reason: 'Owner asked in writing' });
    expect([await wrapped(member.userId), await wrapped(member.userId), await wrapped(pair.b.users.agent.userId)])
      .toEqual([{ member: true, changed: true }, { member: true, changed: false }, { member: false, changed: false }]);
    for (const prisma of [getPrisma(), getWorkerPrisma(), getAuthPrisma()])
      await expect(prisma.$queryRaw`SELECT crm_platform_clear_custom_role(${pair.a.accountId}::uuid,${member.userId}::uuid,'a@b.c','ten characters')`).rejects.toThrow(/permission denied/);
  });
});
