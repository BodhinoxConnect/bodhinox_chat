import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ enabled: true, signedIn: true, connectionReads: 0, logins: 1, further: false, expired: [] as number[] }));

vi.mock('@/lib/meta-ads/pages', () => ({
  listLinkedPages: async () => [{ pageId: '1', isFirst: true }, ...(h.further ? [{ pageId: '2', isFirst: false }] : [])],
}));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    if (!h.signedIn) throw new (await import('@/lib/auth/errors')).UnauthorizedError();
    return { userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: 'viewer', sessionId: 's' };
  },
}));
vi.mock('@/lib/meta-ads/config', async (original) => ({
  ...(await original<typeof import('@/lib/meta-ads/config')>()),
  metaAdsStatus: () => (h.enabled ? { enabled: true, appId: '123', loginConfigId: '456' } : { enabled: false, reason: 'flag_off' }),
}));
vi.mock('@/lib/meta-ads/connection', async (original) => ({
  ...(await original<typeof import('@/lib/meta-ads/connection')>()),
  listConnections: async () => {
    h.connectionReads++;
    return Array.from({ length: h.logins }, (_, i) => ({ id: `c${i + 1}`, status: h.expired.includes(i + 1) ? 'token_invalid' : 'active', scopes: ['ads_read', 'whatsapp_business_manage_events'] }));
  },
}));

import { GET } from './route';

const get = () => GET(new Request('http://x/api/meta-ads/status'));

beforeEach(() => Object.assign(h, { enabled: true, signedIn: true, connectionReads: 0, logins: 1, further: false, expired: [] }));
afterEach(() => vi.unstubAllEnvs());

it('says not enabled, with no connection read, while the flag is off', async () => {
  h.enabled = false;
  const res = await get();
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ enabled: false, reason: 'flag_off', connection: null });
  expect(h.connectionReads).toBe(0);
});

it('gives any member the public config, the connection and the missing permissions', async () => {
  const res = await get();
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  const body = await res.json();
  expect(body).toMatchObject({ enabled: true, appId: '123', loginConfigId: '456', connection: { id: 'c1' } });
  expect(body.missingScopes.insights).toEqual([]);
  expect(body.missingScopes.capi).toEqual([]);
  expect(body.missingScopes.leads).toContain('leads_retrieval');
  expect(body.missingScopes.create).toEqual(['ads_management', 'pages_manage_ads']);
  expect(JSON.stringify(body)).not.toMatch(/secret/i);
});

it('lists every login only while several are on, or there are several', async () => {
  expect(Object.keys(await (await get()).json())).not.toContain('connections');
  vi.stubEnv('META_ADS_MULTI_LOGIN_ENABLED', 'true');
  expect(await (await get()).json()).toMatchObject({ multiLogin: true, connection: { id: 'c1' }, connections: [{ id: 'c1' }] });
  vi.stubEnv('META_ADS_MULTI_LOGIN_ENABLED', '');
  h.logins = 2;
  const body = await (await get()).json();
  expect(body).toMatchObject({ connection: { id: 'c1' }, connections: [{ id: 'c1' }, { id: 'c2' }] });
  // Every login says what its own grant lacks.
  for (const login of body.connections) expect(login.missingScopes).toEqual(body.missingScopes);
  expect(body.connections[1].missingScopes.leads).toContain('leads_retrieval');
  expect(body).not.toHaveProperty('multiLogin');
});

it('judges by a login that works while there is one', async () => {
  const shown = async () => { const body = await (await get()).json(); return [body.connection.id, body.connection.status, (body.connections ?? []).map((c: { status: string }) => c.status)]; };
  h.expired = [1];
  expect(await shown()).toEqual(['c1', 'token_invalid', []]);
  h.logins = 2;
  expect(await shown()).toEqual(['c2', 'active', ['token_invalid', 'active']]);
  h.expired = [1, 2];
  expect(await shown()).toEqual(['c1', 'token_invalid', ['token_invalid', 'token_invalid']]);
});

it('lists the Pages only while several logins are on, or a login has further ones', async () => {
  expect(await (await get()).json()).not.toHaveProperty('pages');
  h.further = true;
  expect(await (await get()).json()).toMatchObject({ pages: [{ pageId: '1' }, { pageId: '2' }] });
  h.further = false;
  vi.stubEnv('META_ADS_MULTI_LOGIN_ENABLED', 'true');
  expect(await (await get()).json()).toMatchObject({ pages: [{ pageId: '1' }] });
});

it('needs a session', async () => {
  h.signedIn = false;
  expect((await get()).status).toBe(401);
});

it('names the lead auto-reply only while its switch is on', async () => {
  expect(await (await get()).json()).not.toHaveProperty('leadFollowup');
  vi.stubEnv('AD_LEAD_FOLLOWUP_ENABLED', 'true');
  expect(await (await get()).json()).toMatchObject({ leadFollowup: true });
  // Backlog 55: the Google Sheet of a form is offered only when Google Sheets works on this server too.
  vi.stubEnv('AD_LEAD_SHEET_ENABLED', 'true');
  expect(await (await get()).json()).not.toHaveProperty('leadSheet');
  for (const [k, v] of Object.entries({ GOOGLE_SHEETS_ENABLED: 'true', GOOGLE_SHEETS_CLIENT_ID: 'c', GOOGLE_SHEETS_CLIENT_SECRET: 's', APP_URL: 'https://app.example' })) vi.stubEnv(k, v);
  expect(await (await get()).json()).toMatchObject({ leadSheet: true });
  vi.stubEnv('AD_LEAD_SHEET_ENABLED', '');
  expect(await (await get()).json()).not.toHaveProperty('leadSheet');
});
