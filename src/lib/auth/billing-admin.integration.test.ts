/// <reference types="vite/client" />
// v3.2-b: the ready-made billing admin. Walks every API handler as that member: outside billing and their own account each
// one refuses, and nothing they can read names a chat, a contact or a campaign. Then the billing table of the design.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { billingEmailRecipients, recordBillingNotice } from '@/lib/billing/billing-notify';
import { loadUsageAlertSettings, usageAlertRecipients } from '@/lib/billing/usage-alert-settings';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encodeEventCursor } from '@/lib/realtime/cursor';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { ROLE_TEMPLATES } from './custom-roles';
import { areaOfPath, OPERATION_AREAS, TABLE_AREAS } from './route-areas';
import { setRouteHeader } from './route-header';
import { clearSessionCacheForTests } from './session-cache';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: true, remaining: 1, reset: Date.now() + 1000, limit: 30 }),
}));

const routeModules = import.meta.glob('/src/app/api/**/route.{ts,tsx}');
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const [TEMPLATE] = ROLE_TEMPLATES;

describe.skipIf(!fixtureDatabaseUrls())('the billing admin, on PostgreSQL', { timeout: 600_000 }, () => {
  let pair: TenantPair;
  let member: FixtureUser;
  let a: string, roleId: string;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  /** Words that are in the workspace's chats, contacts and campaigns, and nowhere else. */
  let secrets: string[] = [];

  async function call(user: FixtureUser, handler: unknown, url: string, params: Record<string, unknown> = {}, method = 'GET', body?: unknown) {
    const request = await signedRequest(user, method, url, method === 'GET' ? undefined : body ?? {});
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const response = await callRoute(handler as never, request, params as never);
    return { status: response.status, response };
  }
  const load = async (path: string) => await routeModules[`/src/app/api/${path}/route.ts`]() as Record<string, unknown>;
  const ask = async (path: string, method = 'GET', body?: unknown, query = '', params = {}) => {
    const { status, response } = await call(member, (await load(path))[method], `/api/${path}${query}`, params, method, body);
    return { status, body: await response.json().catch(() => null) };
  };
  const clean = (text: string, where: string) => { for (const secret of secrets) expect(text.includes(secret), `${where} answers "${secret}"`).toBe(false); };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'bill-adm' });
    a = pair.a.accountId;
    member = pair.a.users.agent;
    // A chat that was theirs, a team they led and a stricter chat setting change nothing.
    await q('UPDATE conversations SET assigned_agent_id=$2,last_message_text=$3 WHERE id=$1', [pair.a.conversationId, member.userId, 'zz-chat-text']);
    await q("UPDATE messages SET content_text='zz-chat-text' WHERE account_id=$1", [a]);
    await q("UPDATE contacts SET name='zz-customer' WHERE account_id=$1", [a]);
    await q("UPDATE broadcasts SET name='zz-campaign' WHERE account_id=$1", [a]);
    const [team] = await q("INSERT INTO teams(account_id,name) VALUES($1,'Desk') RETURNING id", [a]);
    await q('INSERT INTO team_members(account_id,team_id,user_id,is_lead) VALUES($1,$2,$3,true)', [a, team.id, member.userId]);
    const [{ phone }] = await q('SELECT phone FROM contacts WHERE id=$1', [pair.a.contactId]);
    secrets = ['zz-chat-text', 'zz-customer', 'zz-campaign', phone];
    // Made and given through the routes, by the owner.
    vi.stubEnv('CUSTOM_ROLES_ENABLED', 'true');
    const roles = await load('account/roles');
    const { access, base_role, restricted } = (await (await call(pair.a.users.owner, roles.GET, '/api/account/roles')).response.json()).templates[0];
    const made = await call(pair.a.users.owner, roles.POST, '/api/account/roles', {}, 'POST', { name: 'Billing admin', base_role, access, restricted });
    expect(made.status).toBe(201);
    roleId = (await made.response.json()).role.id;
    const given = await call(pair.a.users.owner, (await load('account/members/[id]')).PATCH,
      `/api/account/members/${member.userId}`, { id: member.userId }, 'PATCH', { custom_role_id: roleId });
    expect(given.status).toBe(200);
    // Giving a role ends the sessions; the fixture signs in once per user.
    await q('UPDATE auth_sessions SET revoked_at=NULL WHERE user_id=$1', [member.userId]);
  }, 180_000);
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.stubEnv('CUSTOM_ROLES_ENABLED', 'true');
    clearSessionCacheForTests();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('is refused by every handler outside billing and the own account, and reads no customer text', async () => {
    // Every documented switch on, or a feature's 404 would hide what its handler does. Nothing may leave the machine.
    for (const [, name] of readFileSync('docs/release/feature-flags.md', 'utf8').matchAll(/`([A-Z][A-Z0-9_]*_ENABLED)\b/g)) vi.stubEnv(name, 'true');
    for (const name of ['META_APP_ID', 'META_APP_SECRET', 'META_ADS_LOGIN_CONFIG_ID', 'INSTAGRAM_APP_ID', 'INSTAGRAM_APP_SECRET', 'INSTAGRAM_WEBHOOK_VERIFY_TOKEN', 'SHOPIFY_API_KEY',
      'SHOPIFY_API_SECRET', 'ZOOM_CLIENT_ID', 'ZOOM_CLIENT_SECRET', 'ZOOM_WEBHOOK_SECRET_TOKEN', 'GOOGLE_CALENDAR_CLIENT_ID', 'GOOGLE_CALENDAR_CLIENT_SECRET',
      'GOOGLE_SHEETS_CLIENT_ID', 'GOOGLE_SHEETS_CLIENT_SECRET', 'CRM_HUBSPOT_CLIENT_ID', 'CRM_HUBSPOT_CLIENT_SECRET', 'INSTAGRAM_UNIFIED_CONFIG_ID', 'MESSENGER_LOGIN_CONFIG_ID', 'META_PAGE_WEBHOOK_VERIFY_TOKEN', 'WHATSAPP_CALL_TURN_SECRET']) vi.stubEnv(name, '1234567890123456');
    vi.stubEnv('WHATSAPP_CALL_TURN_URLS', 'turn:turn.example.test:3478');
    vi.stubGlobal('fetch', async () => { throw new Error('no outside call in this test'); });
    const id = randomUUID();
    const open: string[] = [];
    let refused = 0;
    for (const [file, importRoute] of Object.entries(routeModules)) {
      const segments = file.replace('/src/app/api/', '').split('/').slice(0, -1);
      if (segments[0] === 'crm' || segments.some((segment) => segment.startsWith('_'))) continue;
      const params = Object.fromEntries(segments.flatMap((segment) => {
        const [, rest, name] = /^\[{1,2}(\.\.\.)?([^\]]+)\]{1,2}$/.exec(segment) ?? [];
        const known = name === 'provider' ? (segments.includes('crm') ? 'hubspot' : 'delhivery') : id;
        return name ? [[name, rest ? [known] : known]] : [];
      }));
      const url = `/api/${segments.map((segment) => (segment.startsWith('[') ? id : segment)).join('/')}`;
      const area = areaOfPath(url);
      if (area === 'outside' || url === '/api/events') continue;
      const mine = area === 'billing' || area === 'own';
      const handlers = await importRoute() as Record<string, unknown>;
      for (const method of METHODS) {
        // Of their own account only the reads: a write would sign the member out or change the fixture.
        if (!handlers[method] || (mine && method !== 'GET')) continue;
        const { status, response } = await call(member, handlers[method], url, params, method);
        const text = await response.text();
        clean(text, `${method} ${url}`);
        if (mine) continue;
        // A sign-in with another app comes back as a page load, so its refusal is a redirect that says so.
        if (status === 403 || (status === 303 && /=(signed_out|forbidden)\b/.test(response.headers.get('location') ?? ''))) refused++;
        else open.push(`${method} ${url.replaceAll(id, ':id')} (${area}): ${status} ${text.slice(0, 80)} ${response.headers.get('location') ?? ''}`);
      }
    }
    expect(open).toEqual([]);
    expect(refused).toBeGreaterThan(900);
  });

  it('is refused by every browser table and operation that is not their own', async () => {
    const { GET } = await load('crm/[resource]') as { GET: unknown };
    for (const [table, area] of Object.entries(TABLE_AREAS)) {
      const slug = table.replaceAll('_', '-');
      const { status, response } = await call(member, GET, `/api/crm/${slug}`, { resource: slug });
      if (area !== 'own') expect(status, table).toBe(403);
      clean(await response.text(), table);
    }
    const { POST } = await load('crm/actions/[operation]') as { POST: unknown };
    for (const [slug, area] of Object.entries(OPERATION_AREAS))
      if (area !== 'own') expect((await call(member, POST, `/api/crm/actions/${slug}`, { operation: slug }, 'POST')).status, slug).toBe(403);
  });

  it('gets no chat, contact or campaign in live updates, search or files', async () => {
    const mark = randomUUID(), at = Date.now() - 2000;
    const tables = ['conversations', 'messages', 'conversation_notes', 'message_reactions', 'contacts', 'broadcasts', 'deals'];
    for (const [i, table] of tables.entries())
      await q('INSERT INTO outbox_events(account_id,event_type,payload,created_at) VALUES($1,$2,$3,$4)', [a, `${table}.UPDATE`,
        JSON.stringify({ table, eventType: 'UPDATE', new: { id: pair.a.conversationId, conversation_id: pair.a.conversationId, name: 'zz-customer', content_text: 'zz-chat-text' }, old: {} }), new Date(at + i)]);
    await q("INSERT INTO outbox_events(account_id,event_type,payload,created_at) VALUES($1,'member_presence.UPDATE',$2,$3)",
      [a, JSON.stringify({ table: 'member_presence', eventType: 'UPDATE', new: { id: mark, user_id: mark }, old: {} }), new Date(at + 100)]);
    const cursor = encodeEventCursor({ at: new Date(at - 1000).toISOString(), id: '00000000-0000-0000-0000-000000000000' });
    const abort = new AbortController();
    const signed = await signedRequest(member, 'GET', `/api/events?tables=${tables.join(',')},member_presence&cursor=${cursor}`);
    const { GET } = await load('events') as { GET: (request: Request) => Promise<Response> };
    const response = await callRoute(() => GET(new Request(signed, { signal: abort.signal })), signed);
    const reader = response.body!.getReader();
    let output = '';
    try {
      while (!output.includes(mark)) {
        const item = await reader.read();
        if (item.done) break;
        output += new TextDecoder().decode(item.value);
      }
    } finally {
      abort.abort();
      await reader.cancel().catch(() => undefined);
    }
    expect(output).toContain(mark);
    expect(output).not.toContain(pair.a.conversationId);
    clean(output, 'live updates');

    for (const word of secrets) clean(JSON.stringify((await ask('search', 'GET', undefined, `?q=${encodeURIComponent(word)}`)).body), 'search');
    const key = `${a}/bill-adm.jpg`;
    await q("INSERT INTO media_objects(account_id,uploaded_by,bucket,object_key,content_type,byte_size) VALUES($1,$2,'chat-media',$3,'image/jpeg',1)", [a, pair.a.users.owner.userId, key]);
    const { mediaObjectUrl } = await import('@/lib/storage/client');
    await q("UPDATE messages SET media_url=$2 WHERE account_id=$1", [a, mediaObjectUrl('chat-media', key)]);
    const file = await call(member, (await load('media/object')).GET, mediaObjectUrl('chat-media', key));
    expect([403, 404]).toContain(file.status);
    // The library is their "own" address, so the walk above does not ask it for a refusal.
    const library = await load('media/library'), item = await load('media/library/[id]'), gone = randomUUID();
    expect((await call(member, library.GET, '/api/media/library')).status).toBe(403);
    expect((await call(member, library.POST, '/api/media/library', {}, 'POST', {})).status).toBe(403);
    expect((await call(member, item.DELETE, `/api/media/library/${gone}`, { id: gone }, 'DELETE')).status).toBe(403);
  });

  it('reads and changes billing as the table of the design says, with the stricter reads of today', async () => {
    vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', 'true');
    expect(await ask('billing/subscription')).toMatchObject({ status: 200, body: { can_manage: true } });
    for (const path of ['billing/prices', 'billing/add-ons', 'billing/downgrade-plan', 'billing/profile', 'billing/invoices', 'account/plan', 'account/alert-settings/usage'])
      expect((await ask(path)).status, path).toBe(200);
    expect((await ask('billing/invoices/[id]', 'GET', undefined, '', { id: randomUUID() })).status).toBe(404);
    expect((await ask('account/alert-settings/usage', 'PUT', { thresholds: [70], recipients: [member.userId], spend_alert_amount: null })).body.settings)
      .toMatchObject({ thresholds: [70, 100], recipients: [member.userId] });
    await q('DELETE FROM workspace_alert_settings WHERE account_id=$1', [a]);
    // Past the permission check, on to the body: an empty one is refused as invalid, not as forbidden.
    for (const [path, method] of [['billing/subscription', 'POST'], ['billing/checkout', 'POST'], ['billing/profile', 'PUT'], ['billing/add-ons', 'POST'], ['billing/downgrade-plan', 'POST']])
      expect([401, 403], `${method} ${path}`).not.toContain((await ask(path, method, {})).status);

    // Without the billing feature every one of them closes again.
    await q("UPDATE account_roles SET restricted_permissions=array_append(restricted_permissions,'settings.billing') WHERE id=$1", [roleId]);
    clearSessionCacheForTests();
    try {
      expect((await ask('billing/subscription')).body.can_manage).toBe(false);
      for (const path of ['billing/add-ons', 'billing/downgrade-plan', 'billing/profile', 'billing/invoices']) expect((await ask(path)).status, path).toBe(403);
      for (const [path, method] of [['billing/subscription', 'POST'], ['billing/checkout', 'POST'], ['billing/profile', 'PUT']])
        expect((await ask(path, method, {})).status, `${method} ${path}`).toBe(403);
    } finally {
      await q("UPDATE account_roles SET restricted_permissions=array_remove(restricted_permissions,'settings.billing') WHERE id=$1", [roleId]);
      clearSessionCacheForTests();
    }
  });

  it('is told about billing and usage like an owner or admin; other custom roles are not', async () => {
    const { owner, admin, viewer } = pair.a.users;
    const worker = <T,>(work: Parameters<typeof withTenant<T>>[1]) => withTenant({ accountId: a, role: 'owner' }, work, getWorkerPrisma());
    const told = async () => {
      const key = randomUUID();
      await worker((tx) => recordBillingNotice(tx, a, 'invoice_issued', key, { number: 'INV-1' }));
      return {
        rows: (await q('SELECT user_id::text AS u FROM notifications WHERE account_id=$1 AND dedupe_key=$2', [a, `billing:${key}`])).map((row) => row.u).sort(),
        emails: (await billingEmailRecipients(a)).groups.flatMap((group) => group.to).sort(),
        usage: (await worker((tx) => usageAlertRecipients(tx, a, null))).sort(),
        choose: (await loadUsageAlertSettings({ accountId: a, userId: member.userId, role: 'admin' })).admins.map((row) => [row.user_id, row.role]).sort(),
      };
    };
    const expected = (users: FixtureUser[]) => ({
      rows: users.map((user) => user.userId).sort(), emails: users.map((user) => user.email).sort(), usage: users.map((user) => user.userId).sort(),
      choose: users.map((user) => [user.userId, user === owner ? 'owner' : 'admin']).sort(),
    });
    await q('DELETE FROM billing_profiles WHERE account_id=$1', [a]);
    expect(await told()).toEqual(expected([owner, admin, member]));
    const change = (sql: string) => q(`UPDATE account_roles SET ${sql} WHERE id=$1`, [roleId]);
    try {
      await change("access=jsonb_set(access,'{billing}','\"agent\"')");
      expect(await told()).toEqual(expected([owner, admin]));
      await change("access=jsonb_set(access,'{billing}','\"admin\"'),restricted_permissions=array_append(restricted_permissions,'settings.billing')");
      expect(await told()).toEqual(expected([owner, admin]));
      // The same when the workspace took billing from admins, the base role: Plan & usage is closed then too. A plain admin is still told.
      await change("restricted_permissions=array_remove(restricted_permissions,'settings.billing')");
      expect(await told()).toEqual(expected([owner, admin, member]));
      await q("INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,'admin','settings.billing')", [a]);
      clearSessionCacheForTests();
      expect((await ask('billing/profile')).status).toBe(403);
      expect(await told()).toEqual(expected([owner, admin]));
    } finally {
      await change("access=jsonb_set(access,'{billing}','\"admin\"'),restricted_permissions=array_remove(restricted_permissions,'settings.billing')");
      await q('DELETE FROM role_permission_restrictions WHERE account_id=$1', [a]);
      clearSessionCacheForTests();
    }
    expect(viewer.userId).not.toBe(member.userId);
  });

  it('is a template of the owner: listed for admins, made by the owner only, gone with the switch', async () => {
    const roles = await load('account/roles');
    const template = async (user: FixtureUser) => (await (await call(user, roles.GET, '/api/account/roles')).response.json()).templates;
    expect(await template(pair.a.users.owner)).toEqual([{ ...TEMPLATE, can_create: true }]);
    expect(await template(pair.a.users.admin)).toEqual([{ ...TEMPLATE, can_create: false }]);
    const made = await call(pair.a.users.admin, roles.POST, '/api/account/roles', {}, 'POST',
      { name: 'Mine', base_role: TEMPLATE.base_role, access: TEMPLATE.access, restricted: TEMPLATE.restricted });
    expect(made.status).toBe(403);
    vi.stubEnv('CUSTOM_ROLES_ENABLED', '');
    expect((await call(pair.a.users.owner, roles.GET, '/api/account/roles')).status).toBe(404);
    // The member stays limited.
    expect((await ask('billing/profile')).status).toBe(200);
    expect((await call(member, (await load('contacts/duplicates')).GET, '/api/contacts/duplicates')).status).toBe(403);
  });
});
