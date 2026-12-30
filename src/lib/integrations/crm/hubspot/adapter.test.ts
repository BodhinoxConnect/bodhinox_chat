import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));
import { hubspotAdapter as hub } from './adapter';

const SESSION = { connectionId: 'c', credentials: { access_token: 'tok-ACCESS', refresh_token: 'tok-REFRESH' }, externalAccountId: '4242', apiBase: null };
const answer = (status: number, body: unknown) => h.safeFetch.mockResolvedValueOnce({ ok: true, status, body: typeof body === 'string' ? body : JSON.stringify(body) });
const call = (n = 0) => { const [url, init] = h.safeFetch.mock.calls[n]; return { url: url as string, init, json: () => JSON.parse(init.body) }; };
const SCOPES = ['crm.objects.contacts.read', 'crm.objects.contacts.write', 'crm.objects.owners.read'];
const TOKEN = { access_token: 'a', refresh_token: 'r', expires_in: 1800, hub_id: 4242, scopes: SCOPES };

beforeEach(() => {
  h.safeFetch.mockReset();
  for (const [k, v] of Object.entries({ CRM_HUBSPOT_ENABLED: 'true', CRM_HUBSPOT_CLIENT_ID: 'cid', CRM_HUBSPOT_CLIENT_SECRET: 'SECRET', APP_URL: 'https://app.test', CRM_HUBSPOT_REDIRECT_URI: '' }))
    vi.stubEnv(k, v);
});
afterEach(() => {
  for (const [url] of h.safeFetch.mock.calls) {
    expect(url).not.toMatch(/SECRET|tok-|@|9876543210/);
    expect(['api.hubapi.com', 'api.hubspot.com']).toContain(new URL(url).hostname);
  }
  vi.unstubAllEnvs();
});

describe('HubSpot sign-in', () => {
  it('sends the admin to HubSpot without the secret', () => {
    const url = new URL(hub.authorizeUrl!({ state: 'st', codeChallenge: 'c', redirectUri: hub.redirectUri!(), options: {} }));
    expect(`${url.origin}${url.pathname}`).toBe('https://app.hubspot.com/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: 'cid', redirect_uri: 'https://app.test/api/integrations/crm/hubspot/callback', scope: SCOPES.join(' '), state: 'st' });
  });
  it('exchanges the code in the body', async () => {
    answer(200, TOKEN);
    const grant = await hub.exchangeCode!({ code: 'code1', verifier: 'v', redirectUri: 'https://app.test/cb', params: new URLSearchParams() });
    expect(grant).toMatchObject({ credentials: { access_token: 'a', refresh_token: 'r' }, externalAccountId: '4242' });
    expect(call().url).toBe('https://api.hubspot.com/oauth/v3/token');
    expect(Object.fromEntries(new URLSearchParams(call().init.body))).toEqual({ grant_type: 'authorization_code', code: 'code1', redirect_uri: 'https://app.test/cb', client_id: 'cid', client_secret: 'SECRET' });
  });
  it('refuses missing access and an account id that is not a number', async () => {
    const run = () => hub.exchangeCode!({ code: 'c', verifier: 'v', redirectUri: 'https://app.test/cb', params: new URLSearchParams() });
    answer(200, { ...TOKEN, scopes: SCOPES.slice(0, 1) });
    await expect(run()).rejects.toMatchObject({ code: 'missing_scopes' });
    answer(200, { ...TOKEN, hub_id: '42/../1' });
    await expect(run()).rejects.toMatchObject({ code: 'bad_answer' });
  });
  it('tells a withdrawn sign-in from a passing problem', async () => {
    const run = () => hub.refresh!(SESSION.credentials);
    answer(400, { error: 'invalid_grant' });
    await expect(run()).rejects.toMatchObject({ kind: 'auth' });
    answer(400, { status: 'BAD_REFRESH_TOKEN' });
    await expect(run()).rejects.toMatchObject({ kind: 'auth' });
    for (const [status, body] of [[400, { error: 'invalid_client' }], [400, { error: 'invalid_request' }], [403, '<html>Blocked</html>'], [408, '']] as const) {
      answer(status, body);
      await expect(run()).rejects.toMatchObject({ kind: 'unavailable' });
    }
    answer(500, {});
    await expect(run()).rejects.toMatchObject({ kind: 'unavailable' });
    answer(429, {});
    await expect(run()).rejects.toMatchObject({ kind: 'rate_limited' });
    answer(200, { access_token: 'new', expires_in: 1800 });
    expect((await run()).credentials).toEqual({ access_token: 'new', refresh_token: 'tok-REFRESH' });
  });
});

describe('HubSpot contacts', () => {
  const PHONE = '+919876543210';
  it('finds by phone, oldest first, and only the same number', async () => {
    answer(200, { results: [{ id: '1', properties: { phone: '+449876543210' } }, { id: '2', properties: { phone: '098765 43210' } }, { id: '3', properties: { mobilephone: PHONE } }, { id: '4', properties: { phone: '+91 98765 43210' } }] });
    expect(await hub.findByPhone(SESSION, PHONE)).toEqual({ object: 'contact', id: '3', several: true });
    expect(call().url).toBe('https://api.hubapi.com/crm/objects/2026-09/contacts/search');
    expect(call().init.headers.Authorization).toBe('Bearer tok-ACCESS');
    expect(call().json().filterGroups).toHaveLength(5);
    expect(call().json().sorts).toEqual([{ propertyName: 'createdate', direction: 'ASCENDING' }]);
  });
  it('names nobody when the only number that fits has no country code', async () => {
    answer(200, { results: [{ id: '2', properties: { phone: '9876543210' } }] });
    expect(await hub.findByPhone(SESSION, PHONE)).toBe('possible');
  });
  it('searches with fewer fields after a 400', async () => {
    answer(400, {}); answer(200, { results: [] });
    expect(await hub.findByPhone(SESSION, PHONE)).toBeNull();
    expect(call(1).json().filterGroups).toHaveLength(2);
  });
  it('finds by email without putting it in the address', async () => {
    answer(207, { results: [], errors: [{}] });
    expect(await hub.findByEmail(SESSION, 'a@b.example')).toBeNull();
    answer(200, { results: [{ id: '7' }] });
    expect(await hub.findByEmail(SESSION, 'a@b.example')).toEqual({ object: 'contact', id: '7' });
    expect(call().json()).toEqual({ idProperty: 'email', properties: ['email'], inputs: [{ id: 'a@b.example' }] });
  });
  it('creates with the values in the body', async () => {
    answer(201, { id: '99' });
    expect(await hub.createRecord(SESSION, { firstname: 'A' })).toEqual({ object: 'contact', id: '99' });
    expect(call()).toMatchObject({ url: 'https://api.hubapi.com/crm/objects/2026-09/contacts', init: { method: 'POST' } });
    expect(call().json()).toEqual({ properties: { firstname: 'A' } });
  });
  it.each([[401, {}, 'auth', 'unauthorized'], [403, {}, 'rejected', 'not_allowed'], [409, {}, 'rejected', 'already_exists'], [400, {}, 'rejected', 'rejected'],
    [429, {}, 'rate_limited', 'rate_limited'], [502, {}, 'unavailable', 'unreachable'], [201, '<html>', 'unavailable', 'bad_answer'], [201, { id: 'x/1' }, 'unavailable', 'bad_answer']] as const)(
    'maps %s %j to %s', async (status, body, kind, code) => {
      answer(status, body);
      await expect(hub.createRecord(SESSION, {})).rejects.toMatchObject({ kind, code });
    });
  it('treats a timeout as unclear', async () => {
    h.safeFetch.mockResolvedValueOnce({ ok: false, error: 'timeout' });
    await expect(hub.createRecord(SESSION, {})).rejects.toMatchObject({ kind: 'unavailable', code: 'unreachable' });
  });
  it('lists only writable text and number fields', async () => {
    const row = (name: string, over = {}) => ({ name, label: name.toUpperCase(), type: 'string', modificationMetadata: { readOnlyValue: false }, ...over });
    answer(200, { results: [row('b'), row('a', { type: 'number' }), row('c', { hidden: true }), row('d', { calculated: true }), row('e', { modificationMetadata: { readOnlyValue: true } }), row('f', { type: 'enumeration' })] });
    expect(await hub.listFields(SESSION)).toEqual([{ name: 'a', label: 'A', type: 'number' }, { name: 'b', label: 'B', type: 'text' }]);
  });
  it('refuses a record id that is not a number and links to the record', async () => {
    await expect(hub.getRecord(SESSION, 'contact', '../1', [])).rejects.toMatchObject({ code: 'bad_record' });
    await expect(hub.addNote(SESSION, 'contact', 'x', { text: 't', at: new Date() })).rejects.toMatchObject({ code: 'bad_record' });
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(hub.recordUrl({ externalAccountId: '4242' }, 'contact', '9')).toBe('https://app.hubspot.com/contacts/4242/record/0-1/9');
    expect(hub.recordUrl({ externalAccountId: '4242' }, 'contact', 'javascript:1')).toBeNull();
  });
});

describe('HubSpot chat notes (v2.1-i)', () => {
  it('escapes the note text and keeps its lines', async () => {
    answer(201, { id: '55' });
    const at = new Date('2027-01-02T03:04:05Z');
    expect(await hub.addNote(SESSION, 'contact', '9', { text: 'a <b>&</b>\nnext > line', at })).toEqual({ id: '55' });
    expect(call().json().properties).toEqual({ hs_timestamp: at.toISOString(), hs_note_body: 'a &lt;b&gt;&amp;&lt;/b&gt;<br>next &gt; line' });
  });
});

describe('HubSpot call activities (v2.1-j)', () => {
  it('escapes the call text with a <br> per line, marks a missed call NO_ANSWER and never sends a recording URL', async () => {
    answer(201, { id: '77' });
    const at = new Date('2027-01-02T03:04:05Z');
    expect(await hub.logCall(SESSION, 'contact', '9', { at, direction: 'inbound', durationSeconds: 0, completed: false, title: 'Missed WhatsApp call',
      text: 'Outcome: missed\nOpen the chat: https://app.test/inbox?c=1&x=<y>' })).toEqual({ id: '77' });
    const properties = call().json().properties;
    expect(properties).toMatchObject({ hs_call_status: 'NO_ANSWER', hs_call_direction: 'INBOUND', hs_call_duration: '0', hs_call_title: 'Missed WhatsApp call',
      hs_call_body: 'Outcome: missed<br>Open the chat: https://app.test/inbox?c=1&amp;x=&lt;y&gt;' });
    expect(properties).not.toHaveProperty('hs_call_recording_url');
    expect(call().url).toMatch(/\/calls$/);
  });
  it('marks an answered call COMPLETED with its length in milliseconds', async () => {
    answer(201, { id: '78' });
    await hub.logCall(SESSION, 'contact', '9', { at: new Date(), direction: 'outbound', durationSeconds: 75, completed: true, title: 'Outgoing WhatsApp call' });
    expect(call().json().properties).toMatchObject({ hs_call_status: 'COMPLETED', hs_call_direction: 'OUTBOUND', hs_call_duration: '75000', hs_call_body: '' });
  });
});

describe('HubSpot details beside the chat (v2.1-h)', () => {
  it('names the owner and the stage from their own addresses', async () => {
    answer(200, { id: '123', firstName: 'Ravi', lastName: 'K', email: 'ravi@shop.example' });
    answer(200, { name: 'lifecyclestage', options: [{ label: 'Sales qualified lead', value: 'salesqualifiedlead' }] });
    expect(await hub.describeRecord!(SESSION, 'contact', { hubspot_owner_id: '123', lifecyclestage: 'salesqualifiedlead' }))
      .toEqual({ owner: 'Ravi K', stage: 'Sales qualified lead' });
    expect(call(0).url).toBe('https://api.hubapi.com/crm/owners/2026-09/123?idProperty=id');
    expect(call(1).url).toBe('https://api.hubapi.com/crm/properties/2026-09/contacts/lifecyclestage');
  });
  it('makes no owner call for an id that is not a number, and a refused part hides only itself', async () => {
    answer(200, { options: [{ label: 'Lead', value: 'lead' }] });
    expect(await hub.describeRecord!(SESSION, 'contact', { hubspot_owner_id: '1/../2', lifecyclestage: 'lead' })).toEqual({ owner: null, stage: 'Lead' });
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
    answer(403, {}); answer(200, { options: [] });
    expect(await hub.describeRecord!(SESSION, 'contact', { hubspot_owner_id: '5', lifecyclestage: 'lead' })).toEqual({ owner: null, stage: null });
    answer(429, {});
    await expect(hub.describeRecord!(SESSION, 'contact', { hubspot_owner_id: '5', lifecyclestage: null })).rejects.toMatchObject({ kind: 'rate_limited' });
  });
  it('a missing record is null, never an error', async () => {
    answer(404, {});
    expect(await hub.getRecord(SESSION, 'contact', '9', ['firstname'])).toBeNull();
    answer(200, { properties: { firstname: 'Asha', size: 7 } });
    expect(await hub.getRecord(SESSION, 'contact', '9', ['firstname', 'size'])).toEqual({ firstname: 'Asha', size: null });
  });
  it("'display' lists every field that is not hidden or sensitive; 'map' lists the same as before", async () => {
    const row = (name: string, over = {}) => ({ name, label: name.toUpperCase(), type: 'string', modificationMetadata: { readOnlyValue: false }, ...over });
    const rows = [row('b'), row('a', { type: 'number' }), row('c', { hidden: true }), row('d', { calculated: true }), row('e', { modificationMetadata: { readOnlyValue: true } }),
      row('f', { type: 'enumeration' }), row('g', { type: 'datetime', dataSensitivity: 'non_sensitive' }), row('h', { dataSensitivity: 'sensitive' }), row('i', { dataSensitivity: 'highly_sensitive' })];
    answer(200, { results: rows });
    expect((await hub.listFields(SESSION, 'display')).map((f) => f.name)).toEqual(['a', 'b', 'd', 'e', 'f', 'g']);
    answer(200, { results: rows });
    const map = await hub.listFields(SESSION, 'map');
    answer(200, { results: rows });
    expect(await hub.listFields(SESSION)).toEqual(map);
    expect(map.map((f) => f.name)).toEqual(['a', 'b', 'h', 'i']);
  });
});

describe('HubSpot chat-link field (v2.1-k)', () => {
  const LINK = { bodhinox_chat: 'https://app.test/inbox/open?phone=919876543210' };
  it('patches only the given field on the contact', async () => {
    answer(200, { id: '501', properties: {} });
    await hub.updateRecord(SESSION, 'contact', '501', LINK);
    expect(call().init.method).toBe('PATCH');
    expect(call().url).toBe('https://api.hubapi.com/crm/objects/2026-09/contacts/501');
    expect(call().json()).toEqual({ properties: LINK });
  });
  it('an answer for another record is unclear, a 4xx is a refusal, and a bad record is refused before any call', async () => {
    answer(200, { id: '502' });
    await expect(hub.updateRecord(SESSION, 'contact', '501', LINK)).rejects.toMatchObject({ kind: 'unavailable', code: 'bad_answer' });
    answer(400, { message: 'Property values were not valid' });
    await expect(hub.updateRecord(SESSION, 'contact', '501', LINK)).rejects.toMatchObject({ kind: 'rejected' });
    const calls = h.safeFetch.mock.calls.length;
    await expect(hub.updateRecord(SESSION, 'deal', '501', LINK)).rejects.toMatchObject({ code: 'bad_record' });
    expect(h.safeFetch.mock.calls.length).toBe(calls);
  });
});

describe('HubSpot fields for the AI (v3.4-e)', () => {
  const row = (name: string, over = {}) => ({ name, label: name.toUpperCase(), type: 'string', fieldType: 'text', modificationMetadata: { readOnlyValue: false }, ...over });
  const pick = (name: string, over = {}) => row(name, { type: 'enumeration', fieldType: 'select', options: [{ label: 'Gold', value: 'gold_1', hidden: false }], ...over });
  it('offers writable text, number, one-option and date fields, and marks stage and money', async () => {
    answer(200, { results: [
      row('a'), row('b', { type: 'number', fieldType: 'number' }), row('c', { type: 'date', fieldType: 'date' }),
      pick('d', { options: [{ label: 'Gold', value: 'gold_1', hidden: false }, { label: 'Old', value: 'old', hidden: true }, { label: '', value: 'plain' }, { label: 'Two', value: 'x;y' }, { label: 'Empty', value: '' }] }),
      pick('e', { fieldType: 'radio' }), pick('hs_lead_status'),
      row('f', { type: 'number', showCurrencySymbol: true }), row('g', { type: 'number', numberDisplayHint: 'currency' }), row('h', { type: 'number', currencyPropertyName: 'x' }),
    ] });
    const GOLD = [{ value: 'gold_1', label: 'Gold' }], objects = ['contact'];
    expect(await hub.listFields(SESSION, 'ai')).toEqual([
      { name: 'a', label: 'A', type: 'text', objects }, { name: 'b', label: 'B', type: 'number', objects }, { name: 'c', label: 'C', type: 'date', objects },
      { name: 'd', label: 'D', type: 'choice', objects, options: [...GOLD, { value: 'plain', label: 'plain' }] },
      { name: 'e', label: 'E', type: 'choice', objects, options: GOLD },
      { name: 'f', label: 'F', type: 'number', objects, staffOnly: 'money' }, { name: 'g', label: 'G', type: 'number', objects, staffOnly: 'money' },
      { name: 'h', label: 'H', type: 'number', objects, staffOnly: 'money' },
      { name: 'hs_lead_status', label: 'HS_LEAD_STATUS', type: 'choice', objects, options: GOLD, staffOnly: 'stage' },
    ]);
  });
  it.each([
    ['hidden', row('x', { hidden: true })], ['archived', row('x', { archived: true })], ['calculated', row('x', { calculated: true })],
    ['a formula', row('x', { fieldType: 'calculation_equation' })], ['read-only', row('x', { modificationMetadata: { readOnlyValue: true } })],
    ['sensitive', row('x', { dataSensitivity: 'sensitive' })], ['multi-select', pick('x', { fieldType: 'checkbox' })], ['yes or no', pick('x', { fieldType: 'booleancheckbox' })],
    ['an owner', pick('hubspot_owner_id', { externalOptions: true, referencedObjectType: 'OWNER', options: [] })], ['a user', row('x', { referencedObjectType: 'OWNER' })],
    ['a date with a time', row('x', { type: 'datetime', fieldType: 'date' })], ['a choice without options', pick('x', { options: [{ label: 'Old', value: 'old', hidden: true }] })],
    ['a core detail', row('phone')], ['the lifecycle stage, which cannot go back', pick('lifecyclestage')], ['a bad name', row('bad-name')],
  ])('refuses %s', async (_, property) => {
    answer(200, { results: [property] });
    expect(await hub.listFields(SESSION, 'ai')).toEqual([]);
  });
  it('sends a choice as its internal value and a date as YYYY-MM-DD', async () => {
    answer(200, { id: '501' });
    await hub.updateRecord(SESSION, 'contact', '501', { plan: 'gold_1', renewal: '2027-04-22' });
    expect(call().json()).toEqual({ properties: { plan: 'gold_1', renewal: '2027-04-22' } });
  });
});
