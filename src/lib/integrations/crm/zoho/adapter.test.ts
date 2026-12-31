import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

import { chatLinkReady } from '../connection';
import { definitelyNotSent, type CrmError } from '../types';
import { zohoAdapter as zoho } from './adapter';
import { ZOHO_SCOPES, ZOHO_UPDATE_SCOPES } from './config';

const SESSION = {
  connectionId: 'c', credentials: { access_token: 'tok-ACCESS', refresh_token: 'tok-REFRESH', dc: 'in', org_id: '60001', org_name: 'Shop' },
  externalAccountId: 'in:60001', apiBase: 'https://www.zohoapis.in',
};
const CRM = 'https://www.zohoapis.in/crm/v8';
const PHONE = '+919876543210';
const answer = (status: number, body: unknown = '') => h.safeFetch.mockResolvedValueOnce({ ok: true, status, body: typeof body === 'string' ? body : JSON.stringify(body) });
const call = (n = 0) => {
  const [url, init] = h.safeFetch.mock.calls[n];
  return { url: new URL(url as string), init, json: () => JSON.parse(init.body), form: () => Object.fromEntries(new URLSearchParams(init.body)) };
};
const TOKEN = { access_token: 'a', refresh_token: 'r', expires_in: 3600, api_domain: 'https://www.zohoapis.in', token_type: 'Bearer' };
const ORG = { org: [{ zgid: '60001', company_name: ' Shop ' }] };
const inserted = (id: unknown = '77') => ({ data: [{ code: 'SUCCESS', status: 'success', details: { id } }] });
const refusedWith = (code: string) => ({ data: [{ code, status: 'error', message: 'private words', details: {} }] });

beforeEach(() => {
  h.safeFetch.mockReset();
  for (const [k, v] of Object.entries({ CRM_ZOHO_ENABLED: 'true', CRM_ZOHO_CLIENT_ID: 'cid', CRM_ZOHO_CLIENT_SECRET: 'SECRET', APP_URL: 'https://app.test', CRM_ZOHO_REDIRECT_URI: '' }))
    vi.stubEnv(k, v);
});
afterEach(() => {
  for (const [url] of h.safeFetch.mock.calls) expect(url).not.toMatch(/SECRET|tok-|code1|upsert/);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Zoho sign-in', () => {
  const exchange = (accounts: string | null = 'https://accounts.zoho.in') => zoho.exchangeCode!({
    code: 'code1', verifier: 'v', redirectUri: 'https://app.test/cb', params: new URLSearchParams(accounts === null ? {} : { 'accounts-server': accounts }),
  });

  it('sends the admin to Zoho without the secret', () => {
    const url = new URL(zoho.authorizeUrl!({ state: 'st', codeChallenge: 'c', redirectUri: zoho.redirectUri!(), options: {} }));
    expect(`${url.origin}${url.pathname}`).toBe('https://accounts.zoho.com/oauth/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'cid', response_type: 'code', redirect_uri: 'https://app.test/api/integrations/crm/zoho/callback', scope: ZOHO_SCOPES.join(','),
      access_type: 'offline', prompt: 'consent', state: 'st',
    });
    // v2.1-k: an ordinary sign-in asks for no change access; only a sign-in for the chat link adds leads and contacts UPDATE. Never delete or all.
    expect(ZOHO_SCOPES.join()).not.toMatch(/UPDATE|DELETE|ALL/);
    expect(url.searchParams.get('scope')).not.toMatch(/UPDATE|DELETE|ALL/);
    const forLink = new URL(zoho.authorizeUrl!({ state: 'st', codeChallenge: 'c', redirectUri: zoho.redirectUri!(), options: { chat_link: '1' } }));
    expect(forLink.searchParams.get('scope')).toBe([...ZOHO_SCOPES, ...ZOHO_UPDATE_SCOPES].join(','));
    expect(forLink.searchParams.get('scope')).not.toMatch(/DELETE|ALL/);
    expect([...ZOHO_UPDATE_SCOPES]).toEqual(['ZohoCRM.modules.leads.UPDATE', 'ZohoCRM.modules.contacts.UPDATE']);
  });
  it('reads the sign-in choice: nothing, or { chat_link: true }; anything else is refused', () => {
    expect(zoho.parseConnectOptions!(undefined)).toBeUndefined();
    expect(zoho.parseConnectOptions!({})).toBeUndefined();
    expect(zoho.parseConnectOptions!({ chat_link: false })).toBeUndefined();
    expect(zoho.parseConnectOptions!({ chat_link: true })).toEqual({ chat_link: '1' });
    for (const raw of [null, 'x', [], { chat_link: 'yes' }, { chat_link: true, scope: 'ZohoCRM.modules.ALL' }])
      expect(() => zoho.parseConnectOptions!(raw)).toThrow(expect.objectContaining({ code: 'invalid_options' }));
  });
  it('the chat-link field needs the stored change access on Zoho only', () => {
    expect(chatLinkReady({ provider: 'zoho', scopes: [...ZOHO_SCOPES] })).toBe(false);
    expect(chatLinkReady({ provider: 'zoho', scopes: [...ZOHO_SCOPES, ...ZOHO_UPDATE_SCOPES] })).toBe(true);
    expect(chatLinkReady({ provider: 'hubspot', scopes: [] })).toBe(true);
  });
  it('stores the change access only for a sign-in that asked for it and got it', async () => {
    const signIn = (options?: Record<string, string>) => zoho.exchangeCode!({ code: 'code1', verifier: 'v', redirectUri: 'https://app.test/cb',
      params: new URLSearchParams({ 'accounts-server': 'https://accounts.zoho.in' }), ...(options ? { options } : {}) });
    const all = [...ZOHO_SCOPES, ...ZOHO_UPDATE_SCOPES];
    answer(200, { ...TOKEN, scope: all.join(' ') }); answer(200, ORG);
    expect((await signIn()).scopes).toEqual([...ZOHO_SCOPES]);
    answer(200, { ...TOKEN, scope: all.join(' ') }); answer(200, ORG);
    expect((await signIn({ chat_link: '1' })).scopes).toEqual(all);
    answer(200, { ...TOKEN, scope: ZOHO_SCOPES.join(' ') }); answer(200, ORG);
    expect((await signIn({ chat_link: '1' })).scopes).toEqual([...ZOHO_SCOPES]);
  });

  it('exchanges the code in the body, at the right data centre', async () => {
    answer(200, TOKEN); answer(200, ORG);
    expect(await exchange()).toMatchObject({
      credentials: { access_token: 'a', refresh_token: 'r', dc: 'in', org_id: '60001', org_name: 'Shop' },
      externalAccountId: 'in:60001', externalLabel: 'Shop', apiBase: 'https://www.zohoapis.in',
    });
    expect(call().url.href).toBe('https://accounts.zoho.in/oauth/v2/token');
    expect(call().form()).toEqual({ grant_type: 'authorization_code', code: 'code1', redirect_uri: 'https://app.test/cb', client_id: 'cid', client_secret: 'SECRET' });
    expect(call(1).url.href).toBe(`${CRM}/org`);
    expect(call(1).init.headers.Authorization).toBe('Zoho-oauthtoken a');
  });

  it.each(['https://accounts.zoho.in.evil.test', 'https://evil.test', 'http://accounts.zoho.in', '', null])('sends nothing anywhere for accounts server %j', async (value) => {
    await expect(exchange(value)).rejects.toMatchObject({ kind: 'blocked', code: 'unexpected_host' });
    expect(h.safeFetch).not.toHaveBeenCalled();
  });

  it.each(['https://evil.test', 'https://www.zohoapis.com', 'https://sandbox.zohoapis.in', 'https://www.zohoapis.in/'])('refuses the API domain %s before using the token', async (api_domain) => {
    answer(200, { ...TOKEN, api_domain });
    await expect(exchange()).rejects.toMatchObject({ code: 'unexpected_host' });
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
  });

  it('refuses a sign-in it could not keep or name', async () => {
    answer(200, { ...TOKEN, refresh_token: undefined });
    await expect(exchange()).rejects.toMatchObject({ kind: 'rejected', code: 'no_refresh_token' });
    answer(200, TOKEN); answer(200, { org: [{ zgid: '1/../2' }] });
    await expect(exchange()).rejects.toMatchObject({ code: 'bad_answer' });
    answer(200, { ...TOKEN, scope: ZOHO_SCOPES.slice(1).join(' ') });
    await expect(exchange()).rejects.toMatchObject({ code: 'missing_scopes' });
    answer(200, { ...TOKEN, scope: ZOHO_SCOPES.join(' ') }); answer(401, { code: 'OAUTH_SCOPE_MISMATCH' });
    await expect(exchange()).rejects.toMatchObject({ code: 'missing_scopes' });
    answer(200, { error: 'invalid_code' });
    await expect(exchange()).rejects.toMatchObject({ kind: 'rejected', code: 'invalid_code' });
  });

  it('renews at the stored data centre and keeps the rest', async () => {
    answer(200, { access_token: 'new', expires_in: 3600, api_domain: 'https://www.zohoapis.in' });
    expect(await zoho.refresh!(SESSION.credentials)).toMatchObject({
      credentials: { ...SESSION.credentials, access_token: 'new' }, externalAccountId: 'in:60001', externalLabel: 'Shop',
    });
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
    expect(call().url.href).toBe('https://accounts.zoho.in/oauth/v2/token');
    expect(call().form()).toEqual({ grant_type: 'refresh_token', refresh_token: 'tok-REFRESH', client_id: 'cid', client_secret: 'SECRET' });
    await expect(zoho.refresh!({ ...SESSION.credentials, dc: 'evil.test' })).rejects.toMatchObject({ kind: 'blocked' });
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
  });

  it.each([[200, { error: 'invalid_code' }, 'auth'], [400, { error: 'invalid_grant' }, 'auth'], [200, { error: 'invalid_client' }, 'unavailable'], [400, { error: 'invalid_client' }, 'unavailable'],
    [400, { error: 'Access Denied' }, 'rate_limited'], [429, {}, 'rate_limited'], [502, { error: 'invalid_code' }, 'unavailable'], [403, '<html>', 'unavailable'], [200, '<html>', 'unavailable']] as const)(
    'reads a renewal answered with %s %j as %s', async (status, body, kind) => {
      answer(status, body);
      await expect(zoho.refresh!(SESSION.credentials)).rejects.toMatchObject({ kind });
    });
  it('reads no answer to a renewal as a passing problem', async () => {
    h.safeFetch.mockResolvedValueOnce({ ok: false, error: 'timeout' });
    await expect(zoho.refresh!(SESSION.credentials)).rejects.toMatchObject({ kind: 'unavailable' });
  });
});

describe('finding a person in Zoho', () => {
  const found = (...data: unknown[]) => answer(200, { data });

  it('asks Leads, then Contacts, with and without the country code', async () => {
    for (let i = 0; i < 4; i += 1) answer(204);
    expect(await zoho.findByPhone(SESSION, PHONE)).toBeNull();
    expect([0, 1, 2, 3].map((n) => [call(n).url.pathname, call(n).url.searchParams.get('phone')])).toEqual([
      ['/crm/v8/Leads/search', '919876543210'], ['/crm/v8/Leads/search', '9876543210'],
      ['/crm/v8/Contacts/search', '919876543210'], ['/crm/v8/Contacts/search', '9876543210'],
    ]);
    expect(call().url.searchParams.get('fields')).toBe('id,Phone,Mobile,Created_Time');
    expect(call(2).url.searchParams.get('fields')).toBe('id,Phone,Mobile,Home_Phone,Other_Phone,Created_Time');
    // Zoho searches approved records only unless told: a web-form lead waiting for review would be added twice.
    for (const n of [0, 1, 2, 3]) expect(call(n).url.searchParams.get('approved')).toBe('both');
    // The whole query, nothing stuck to the end of it.
    expect(Object.fromEntries(call(2).url.searchParams)).toEqual({ phone: '919876543210', approved: 'both', fields: 'id,Phone,Mobile,Home_Phone,Other_Phone,Created_Time', per_page: '50' });
    for (const n of [0, 1, 2, 3]) expect(call(n).url.search).toMatch(/&per_page=50$/);
  });
  it('leaves off a three-digit country code whole', async () => {
    answer(204); found({ id: '5', Mobile: '050 123 4567' }); answer(204); answer(204);
    expect(await zoho.findByPhone(SESSION, '+971501234567')).toBe('possible');
    expect(call(1).url.searchParams.get('phone')).toBe('501234567');
  });
  it.each(['+91 98765 43210', '919876543210'])('knows %s is the same number', async (Mobile) => {
    found({ id: '5', Mobile });
    expect(await zoho.findByPhone(SESSION, PHONE)).toEqual({ object: 'leads', id: '5' });
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
  });
  // Without its country code the number may be somebody in another country (phoneMatch): nobody is linked, and nobody is added.
  it.each(['9876543210', '09876543210'])('reads %s as only a possible match and keeps looking for the same number', async (Mobile) => {
    found({ id: '5', Mobile }); answer(204); answer(204); answer(204);
    expect(await zoho.findByPhone(SESSION, PHONE)).toBe('possible');
    expect(h.safeFetch).toHaveBeenCalledTimes(4);
  });
  it('prefers the same number in Contacts over a possible one in Leads', async () => {
    found({ id: '5', Mobile: '9876543210' }); answer(204); found({ id: '7', Phone: PHONE });
    expect(await zoho.findByPhone(SESSION, PHONE)).toEqual({ object: 'contacts', id: '7' });
  });
  const phoneField = (api_name: string, data_type = 'phone') => ({ api_name, data_type });
  it('ignores a similar number and finds the contact', async () => {
    found({ id: '5', Phone: '+449876543210' }, { id: '6', Phone: null, Mobile: '+919876543211' });
    answer(200, { fields: [phoneField('Phone'), phoneField('Mobile'), phoneField('City', 'text')] });
    answer(204); found({ id: '7', Other_Phone: PHONE });
    expect(await zoho.findByPhone(SESSION, PHONE)).toEqual({ object: 'contacts', id: '7' });
    expect(call(1).url.href).toBe(`${CRM}/settings/fields?module=Leads`);
    expect(h.safeFetch).toHaveBeenCalledTimes(4);
  });
  it('finds a number kept only in a custom phone field', async () => {
    found({ id: '5', Phone: null, Mobile: null });
    answer(200, { fields: [phoneField('Phone'), phoneField('Mobile'), phoneField('WhatsApp_Number'), phoneField('$bad'), phoneField('Notes', 'textarea')] });
    found({ id: '5', Phone: null, Mobile: null, WhatsApp_Number: '+91 98765 43210' });
    expect(await zoho.findByPhone(SESSION, PHONE)).toEqual({ object: 'leads', id: '5' });
    expect(call(2).url.searchParams.get('fields')).toBe('id,Phone,Mobile,WhatsApp_Number,Created_Time');
    expect(call(2).url.searchParams.get('approved')).toBe('both');
  });
  it('never adds again someone Zoho matched whose number it hides', async () => {
    found({ id: '5', Phone: null, Mobile: '' });
    answer(200, { fields: [phoneField('Phone'), phoneField('Mobile')] });
    await expect(zoho.findByPhone(SESSION, PHONE)).rejects.toMatchObject({ kind: 'rejected', code: 'unverified_match' });
    found({ id: '5', Phone: null });
    answer(200, { fields: [phoneField('Phone'), phoneField('Mobile'), phoneField('WhatsApp_Number')] });
    found({ id: '5', Phone: null, WhatsApp_Number: null });
    await expect(zoho.findByPhone(SESSION, PHONE)).rejects.toMatchObject({ code: 'unverified_match' });
  });
  it('asks again with the phone fields the organisation has', async () => {
    answer(204); answer(204);
    answer(400, { code: 'INVALID_DATA' }); answer(200, { fields: [phoneField('Phone'), phoneField('Mobile')] }); found({ id: '7', Mobile: PHONE });
    expect(await zoho.findByPhone(SESSION, PHONE)).toEqual({ object: 'contacts', id: '7' });
    expect(call(3).url.href).toBe(`${CRM}/settings/fields?module=Contacts`);
    expect(call(4).url.searchParams.get('fields')).toBe('id,Phone,Mobile,Created_Time');
  });
  it('takes the oldest of several', async () => {
    found({ id: '1', Phone: PHONE, Created_Time: '2026-05-01T10:00:00+05:30' }, { id: '3', Phone: PHONE, Created_Time: '2025-05-01T10:00:00+05:30' },
      { id: '2', Mobile: PHONE, Created_Time: '2025-05-01T10:00:00+05:30' }, { id: '0', Phone: PHONE });
    expect(await zoho.findByPhone(SESSION, PHONE)).toEqual({ object: 'leads', id: '2', several: true });
  });
  it('never reads a refused or broken search as nobody found', async () => {
    answer(400, { code: 'SOMETHING_ELSE' });
    await expect(zoho.findByPhone(SESSION, PHONE)).rejects.toMatchObject({ kind: 'rejected' });
    answer(400, { code: 'INVALID_DATA' }); answer(200, { fields: [phoneField('Phone')] }); answer(400, { code: 'INVALID_DATA' });
    await expect(zoho.findByPhone(SESSION, PHONE)).rejects.toMatchObject({ kind: 'rejected' });
    answer(200, '<html>');
    await expect(zoho.findByPhone(SESSION, PHONE)).rejects.toMatchObject({ kind: 'unavailable' });
    answer(200, {});
    await expect(zoho.findByPhone(SESSION, PHONE)).rejects.toMatchObject({ kind: 'unavailable' });
  });
  it('compares email addresses itself', async () => {
    found({ id: '5', Email: 'xa+b@shop.example' }); found({ id: '6', Secondary_Email: 'A+B@Shop.example' });
    expect(await zoho.findByEmail(SESSION, 'a+b@shop.example')).toEqual({ object: 'contacts', id: '6' });
    expect(call().url.search).toContain('email=a%2Bb%40shop.example');
    expect(call().url.searchParams.get('approved')).toBe('both');
    expect(Object.fromEntries(call().url.searchParams)).toEqual({ email: 'a+b@shop.example', approved: 'both', fields: 'id,Email,Secondary_Email,Created_Time', per_page: '50' });
    expect(call(1).url.search).toMatch(/&per_page=50$/);
    for (let i = 0; i < 4; i += 1) answer(400, { code: i % 2 ? 'INVALID_DATA' : 'INVALID_QUERY' });
    expect(await zoho.findByEmail(SESSION, "o'b@shop.example")).toBeNull();
    answer(400, { code: 'SOMETHING_ELSE' });
    await expect(zoho.findByEmail(SESSION, 'a@b.example')).rejects.toMatchObject({ kind: 'rejected' });
  });
  it('still looks by Email when the organisation has no Secondary_Email', async () => {
    h.safeFetch.mockReset();
    answer(400, { code: 'INVALID_QUERY' }); found({ id: '5', Email: 'A@shop.example', Secondary_Email: 'a@shop.example' });
    expect(await zoho.findByEmail(SESSION, 'a@shop.example')).toEqual({ object: 'leads', id: '5' });
    expect(call(1).url.searchParams.get('fields')).toBe('id,Email,Created_Time');
  });
});

describe('adding a lead', () => {
  it('inserts, never upserts, and leaves the customer\'s workflows on', async () => {
    answer(201, inserted());
    expect(await zoho.createRecord(SESSION, { First_Name: 'Asha', Last_Name: 'Rao', Mobile: PHONE, Email: 'a@b.example' })).toEqual({ object: 'leads', id: '77' });
    expect(call().url.href).toBe(`${CRM}/Leads`);
    expect(call().init.method).toBe('POST');
    expect(call().json()).toEqual({ data: [{ First_Name: 'Asha', Last_Name: 'Rao', Mobile: PHONE, Email: 'a@b.example' }] });
  });
  it.each([[{ First_Name: 'Asha', Mobile: PHONE }, { Last_Name: 'Asha', Mobile: PHONE }], [{ Mobile: PHONE }, { Last_Name: PHONE, Mobile: PHONE }],
    [{ Last_Name: 'R', Email: 'nope' }, { Last_Name: 'R' }], [{ Last_Name: 'R', Email: `${'a'.repeat(95)}@b.example` }, { Last_Name: 'R' }],
    [{ First_Name: 'f'.repeat(50), Last_Name: '\u{1F600}'.repeat(90), Company: 'c'.repeat(300), City: 'd'.repeat(120) },
      { First_Name: 'f'.repeat(40), Last_Name: '\u{1F600}'.repeat(80), Company: 'c'.repeat(200), City: 'd'.repeat(100) }],
    [{ Last_Name: 'R', Mobile: `+${'9'.repeat(300)}`, Size: 's'.repeat(300) }, { Last_Name: 'R', Mobile: `+${'9'.repeat(300)}`, Size: 's'.repeat(255) }]])(
    'makes %j fit', async (values, sent) => {
      answer(201, inserted());
      await zoho.createRecord(SESSION, values as Record<string, string>);
      expect(call().json()).toEqual({ data: [sent] });
    });
  const outcome = async () => (await zoho.createRecord(SESSION, { Last_Name: 'R' }).then(() => null, (e: CrmError) => e))!;
  it.each([[400, refusedWith('DUPLICATE_DATA'), 'already_exists'], [202, refusedWith('DUPLICATE_DATA'), 'already_exists'], [202, refusedWith('MANDATORY_NOT_FOUND'), 'missing_required_field'],
    [400, refusedWith('INVALID_DATA'), 'invalid_value'], [202, refusedWith('constructor'), 'rejected'], [403, { code: 'NO_PERMISSION' }, 'not_allowed'], [200, refusedWith('NO_PERMISSION'), 'not_allowed'],
    [401, { code: 'INVALID_TOKEN' }, 'unauthorized'], [401, { code: 'OAUTH_SCOPE_MISMATCH' }, 'not_allowed'], [429, {}, 'rate_limited'], [400, '<html>', 'rejected']] as const)(
    'reads %s %j as the refusal %s', async (status, body, code) => {
      answer(status, body);
      const error = await outcome();
      expect(error).toMatchObject({ code });
      expect(definitelyNotSent(error)).toBe(true);
    });
  it.each([[201, '<html>'], [201, {}], [201, { data: [] }], [201, inserted(77)], [201, inserted('7/1')], [200, refusedWith('INTERNAL_ERROR')], [204, ''], [500, refusedWith('DUPLICATE_DATA')], [408, ''], [302, '']] as const)(
    'cannot tell what happened after %s %j', async (status, body) => {
      answer(status, body);
      expect(definitelyNotSent(await outcome())).toBe(false);
    });
  it('cannot tell what happened after a timeout', async () => {
    h.safeFetch.mockResolvedValueOnce({ ok: false, error: 'timeout' });
    expect(definitelyNotSent(await outcome())).toBe(false);
  });
  it('asks for a new token only when the token is the problem', async () => {
    answer(401, { code: 'INVALID_TOKEN' });
    expect((await outcome()).kind).toBe('auth');
    answer(401, { code: 'OAUTH_SCOPE_MISMATCH' });
    expect((await outcome()).kind).toBe('rejected');
  });
});

describe('other Zoho calls', () => {
  const AT = new Date('2026-12-01T10:20:30.456Z');

  it('lists the text fields of a lead that we may fill', async () => {
    // Website, email and phone fields are not offered: Zoho checks their form and the framework sends free text.
    const row = (api_name: string, over = {}) => ({ api_name, field_label: `L ${api_name}`, data_type: 'text', visible: true, read_only: false, field_read_only: false, operation_type: { api_create: true }, ...over });
    answer(200, { fields: [row('Size'), row('Notes__c', { data_type: 'textarea' }), row('Mobile'), row('N', { data_type: 'integer' }), row('O', { data_type: 'ownerlookup' }), row('H', { visible: false }),
      row('R', { read_only: true }), row('F', { field_read_only: true }), row('C', { operation_type: { api_create: false } }), row('$x'), row('W', { data_type: 'website' }), row('E', { data_type: 'email' }), row('P', { data_type: 'phone' })] });
    expect(await zoho.listFields(SESSION)).toEqual([{ name: 'Notes__c', label: 'L Notes__c', type: 'text' }, { name: 'Size', label: 'L Size', type: 'text' }]);
    expect(call().url.href).toBe(`${CRM}/settings/fields?module=Leads`);
  });
  it('offers to show only fields that both leads and contacts have', async () => {
    const row = (api_name: string, over = {}) => ({ api_name, field_label: `L ${api_name}`, data_type: 'text', visible: true, read_only: true, ...over });
    answer(200, { fields: [row('Owner', { data_type: 'ownerlookup' }), row('Lead_Status', { data_type: 'picklist' }), row('Company'), row('Shared__c'), row('H', { visible: false }), row('$x')] });
    answer(200, { fields: [row('Owner'), row('Shared__c'), row('H'), row('$x'), row('Account_Name')] });
    expect(await zoho.listFields(SESSION, 'display')).toEqual([{ name: 'Owner', label: 'L Owner', type: 'text' }, { name: 'Shared__c', label: 'L Shared__c', type: 'text' }]);
    expect([call(0).url.href, call(1).url.href]).toEqual([`${CRM}/settings/fields?module=Leads`, `${CRM}/settings/fields?module=Contacts`]);
  });
  it('reads a record as text', async () => {
    answer(200, { data: [{ Owner: { name: 'Ravi', id: '1' }, Rating: 5, Tag: [1], City: null }] });
    expect(await zoho.getRecord(SESSION, 'contacts', '9', ['Owner', 'Rating', 'Tag', 'City'])).toEqual({ Owner: 'Ravi', Rating: '5', Tag: null, City: null });
    expect(call().url.href).toBe(`${CRM}/Contacts/9?fields=Owner%2CRating%2CTag%2CCity`);
    answer(204); expect(await zoho.getRecord(SESSION, 'leads', '9', ['City'])).toBeNull();
    answer(404, {}); expect(await zoho.getRecord(SESSION, 'leads', '9', ['City'])).toBeNull();
  });
  it('refuses a bad record or field name before any call', async () => {
    for (const [object, id, fields] of [['leads', '../1', []], ['Leads', '1', []], ['constructor', '1', []], ['leads', '1', ['a,b&c']], ['leads', '1', Array(51).fill('A')]] as const)
      await expect(zoho.getRecord(SESSION, object, id, [...fields])).rejects.toMatchObject({ kind: 'rejected' });
    await expect(zoho.addNote(SESSION, 'leads', 'x', { text: 't', at: AT })).rejects.toMatchObject({ code: 'bad_record' });
    await expect(zoho.logCall(SESSION, 'deals', '1', { at: AT, direction: 'inbound', durationSeconds: 1, completed: true, title: 't' })).rejects.toMatchObject({ code: 'bad_record' });
    expect(h.safeFetch).not.toHaveBeenCalled();
  });
  it.each([['leads', 'Leads'], ['contacts', 'Contacts']])('adds a note to %s', async (object, name) => {
    answer(201, inserted());
    expect(await zoho.addNote(SESSION, object, '9', { text: 'Hello', at: AT })).toEqual({ id: '77' });
    expect(call().url.href).toBe(`${CRM}/${name}/9/Notes`);
    expect(call().json()).toEqual({ data: [{ Note_Title: '2026-12-01 10:20 UTC', Note_Content: 'Hello', Parent_Id: { module: { api_name: name }, id: '9' } }] });
  });
  it('logs a call', async () => {
    const base = { at: AT, direction: 'inbound' as const, durationSeconds: 3_661, completed: true, title: 'Call', text: 'Summary', recordingUrl: 'https://app.test/r' };
    for (let i = 0; i < 4; i += 1) answer(201, inserted());
    await zoho.logCall(SESSION, 'leads', '9', base);
    expect(call().url.href).toBe(`${CRM}/Calls`);
    expect(call().json()).toEqual({ data: [{
      Subject: 'Call', Call_Type: 'Inbound', Call_Start_Time: '2026-12-01T10:20:30+00:00', Call_Duration: '01:02', Description: 'Summary\nhttps://app.test/r', What_Id: { id: '9' }, $se_module: 'Leads',
    }] });
    await zoho.logCall(SESSION, 'contacts', '9', { at: AT, direction: 'inbound', durationSeconds: 0, completed: false, title: 'Call' });
    expect(call(1).json()).toEqual({ data: [{ Subject: 'Call', Call_Type: 'Missed', Call_Start_Time: '2026-12-01T10:20:30+00:00', Who_Id: { id: '9' } }] });
    const now = new Date();
    await zoho.logCall(SESSION, 'contacts', '9', { at: now, direction: 'outbound', durationSeconds: 61, completed: true, title: 'Call' });
    const sent = call(2).json().data[0];
    expect(sent).toMatchObject({ Call_Type: 'Outbound', Call_Duration: '00:02' });
    expect(Date.parse(sent.Call_Start_Time) + 120_000).toBeLessThanOrEqual(Date.now());
    // Unanswered outbound: Zoho has no status for it and refuses a zero duration, so the description says so.
    await zoho.logCall(SESSION, 'leads', '9', { at: AT, direction: 'outbound', durationSeconds: 0, completed: false, title: 'Call', text: 'Busy' });
    expect(call(3).json().data[0]).toMatchObject({ Call_Type: 'Outbound', Call_Duration: '00:01', Description: 'Not answered\nBusy' });
  });
  it('links to the record at its own data centre', () => {
    expect(zoho.recordUrl({ externalAccountId: 'in:60001' }, 'leads', '9')).toBe('https://crm.zoho.in/crm/org60001/tab/Leads/9');
    expect(zoho.recordUrl({ externalAccountId: 'ca:60001' }, 'contacts', '9')).toBe('https://crm.zohocloud.ca/crm/org60001/tab/Contacts/9');
    for (const [account, object, id] of [['xx:1', 'leads', '9'], ['in:', 'leads', '9'], ['60001', 'leads', '9'], ['in:a/b', 'leads', '9'], ['in:1', 'Leads', '9'], ['in:1', 'leads', 'javascript:1']])
      expect(zoho.recordUrl({ externalAccountId: account }, object, id), account).toBeNull();
  });
  it('tells nobody who the person is', async () => {
    const lines: unknown[] = [];
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args); });
    const values = { Last_Name: 'Secretname', Mobile: PHONE, Email: 'a@secret.example' };
    answer(201, inserted()); await zoho.createRecord(SESSION, values);
    const errors: Error[] = [];
    const keep = (e: Error) => { errors.push(e); };
    answer(400, refusedWith('INVALID_DATA')); await zoho.createRecord(SESSION, values).catch(keep);
    h.safeFetch.mockResolvedValueOnce({ ok: false, error: 'timeout' }); await zoho.findByPhone(SESSION, PHONE).catch(keep);
    answer(400, { code: 'X', message: 'private words' }); await zoho.findByEmail(SESSION, values.Email).catch(keep);
    expect(errors).toHaveLength(3);
    expect(lines).toEqual([]);
    const text = errors.map((e) => `${e.message} ${JSON.stringify(e)}`).join();
    expect(text).not.toMatch(/Secretname|9876543210|secret\.example|tok-|SECRET|https?:|private/);
  });
});

describe('Zoho chat-link field (v2.1-k)', () => {
  const LINK = { Bodhinox_Chat: 'https://app.test/inbox/open?phone=919876543210' };
  it('puts the one field on the record without running its workflows', async () => {
    answer(200, { data: [{ code: 'SUCCESS', status: 'success', details: { id: '9' } }] });
    await zoho.updateRecord(SESSION, 'leads', '9', LINK);
    expect(call().init.method).toBe('PUT');
    expect(call().url.href).toBe(`${CRM}/Leads/9`);
    expect(call().json()).toEqual({ data: [LINK], trigger: [] });
  });
  it('maps refusals like a create, and anything else is unclear', async () => {
    answer(200, refusedWith('INVALID_DATA'));
    await expect(zoho.updateRecord(SESSION, 'contacts', '9', LINK)).rejects.toMatchObject({ kind: 'rejected', code: 'invalid_value' });
    answer(200, refusedWith('INTERNAL_ERROR'));
    const unclear = await zoho.updateRecord(SESSION, 'contacts', '9', LINK).catch((e: CrmError) => e);
    expect(unclear).toMatchObject({ kind: 'unavailable', code: 'bad_answer' });
    expect(definitelyNotSent(unclear as CrmError)).toBe(false);
    await expect(zoho.updateRecord(SESSION, 'deals', '9', LINK)).rejects.toMatchObject({ code: 'bad_record' });
  });
  it('a connection made before the change access is told not_allowed, not signed out', async () => {
    answer(401, { code: 'OAUTH_SCOPE_MISMATCH' });
    await expect(zoho.updateRecord(SESSION, 'leads', '9', LINK)).rejects.toMatchObject({ kind: 'rejected', code: 'not_allowed' });
  });
  it('a token answer without the change access is still accepted, at sign-in and on renewal', async () => {
    answer(200, { ...TOKEN, scope: ZOHO_SCOPES.join(' ') }); answer(200, ORG);
    const grant = await zoho.exchangeCode!({ code: 'code1', verifier: 'v', redirectUri: 'https://app.test/cb', params: new URLSearchParams({ 'accounts-server': 'https://accounts.zoho.in' }) });
    expect(grant.scopes).toEqual([...ZOHO_SCOPES]);
    answer(200, { access_token: 'new', expires_in: 3600, api_domain: 'https://www.zohoapis.in', scope: ZOHO_SCOPES.join(' ') });
    expect(await zoho.refresh!(SESSION.credentials)).toMatchObject({ credentials: { access_token: 'new' } });
  });
  it('left-b: a contact has no Company and calls its city Mailing_City; a lead keeps both; nothing left means no call', async () => {
    answer(200, { data: [{ status: 'success', code: 'SUCCESS', details: { id: '9' } }] });
    await zoho.updateRecord(SESSION, 'contacts', '9', { Company: 'Rao & Co', City: 'Pune' });
    expect(call().json().data).toEqual([{ Mailing_City: 'Pune' }]);
    answer(200, { data: [{ status: 'success', code: 'SUCCESS', details: { id: '9' } }] });
    await zoho.updateRecord(SESSION, 'leads', '9', { Company: 'Rao & Co', City: 'Pune' });
    expect(call(1).json().data).toEqual([{ Company: 'Rao & Co', City: 'Pune' }]);
    const calls = h.safeFetch.mock.calls.length;
    await zoho.updateRecord(SESSION, 'contacts', '9', { Company: 'Rao & Co' });
    expect(h.safeFetch.mock.calls.length).toBe(calls);
  });
});

describe('Zoho fields for the AI (v3.4-e)', () => {
  const row = (api_name: string, over = {}) => ({ api_name, field_label: `L ${api_name}`, data_type: 'text', visible: true, read_only: false, field_read_only: false,
    operation_type: { api_create: true, api_update: true }, ...over });
  const option = (name: string, over = {}) => ({ display_value: name, actual_value: name, reference_value: name, type: 'used', ...over });
  const pick = (api_name: string, ...values: object[]) => row(api_name, { data_type: 'picklist', pick_list_values: values });
  const list = async (leads: object[], contacts: object[] = []) => {
    answer(200, { fields: leads }); answer(200, { fields: contacts });
    return zoho.listFields(SESSION, 'ai');
  };
  it('offers writable text, pick list and date fields of leads and contacts, each with the records that have it', async () => {
    expect(await list(
      [row('A'), row('B', { data_type: 'date' }), pick('C', option('-None-'), option('Hot'), option('Old', { type: 'unused' }), option('Shown', { actual_value: 'Actual' }), option('Lead only')),
        pick('Lead_Status', option('New')), pick('Currency', option('INR')), row('Mixed'), pick('Apart', option('One'))],
      [row('B', { data_type: 'date' }), pick('C', option('Hot'), option('Contact only')), row('D', { data_type: 'textarea' }), row('Mixed', { data_type: 'date' }), pick('Apart', option('Two'))],
    )).toEqual([
      { name: 'A', label: 'L A', type: 'text', objects: ['leads'] }, { name: 'B', label: 'L B', type: 'date', objects: ['leads', 'contacts'] },
      { name: 'C', label: 'L C', type: 'choice', objects: ['leads', 'contacts'], options: [{ value: 'Hot', label: 'Hot' }] },
      { name: 'Currency', label: 'L Currency', type: 'choice', objects: ['leads'], options: [{ value: 'INR', label: 'INR' }], staffOnly: 'money' },
      { name: 'D', label: 'L D', type: 'text', objects: ['contacts'] },
      { name: 'Lead_Status', label: 'L Lead_Status', type: 'choice', objects: ['leads'], options: [{ value: 'New', label: 'New' }], staffOnly: 'stage' },
    ]);
    expect([call(0).url.href, call(1).url.href]).toEqual([`${CRM}/settings/fields?module=Leads`, `${CRM}/settings/fields?module=Contacts`]);
  });
  it.each([
    ['hidden', { visible: false }], ['read-only for us', { read_only: true }], ['read-only', { field_read_only: true }], ['not changed by the API', { operation_type: { api_create: true, api_update: false } }],
    ['multi-select', { data_type: 'multiselectpicklist', pick_list_values: [option('Hot')] }], ['an owner', { data_type: 'ownerlookup' }], ['a user', { data_type: 'userlookup' }],
    ['a formula', { data_type: 'formula' }], ['a number', { data_type: 'integer' }], ['money', { data_type: 'currency' }], ['a date with a time', { data_type: 'datetime' }],
    ['a choice without options', { data_type: 'picklist', pick_list_values: [option('-None-')] }], ['a type like constructor', { data_type: 'constructor' }],
    ['a core detail', { api_name: 'Mobile' }], ['a contact\'s city', { api_name: 'Mailing_City' }], ['a bad name', { api_name: '$x' }],
  ])('refuses %s', async (_, over) => {
    expect(await list([row('X', over)])).toEqual([]);
  });
  it('sends a pick list value as text and a date as yyyy-MM-dd', async () => {
    answer(200, { data: [{ code: 'SUCCESS', status: 'success', details: { id: '9' } }] });
    await zoho.updateRecord(SESSION, 'contacts', '9', { Rating: 'Hot', Renewal: '2027-04-22' });
    expect(call().json()).toEqual({ data: [{ Rating: 'Hot', Renewal: '2027-04-22' }], trigger: [] });
  });
});
