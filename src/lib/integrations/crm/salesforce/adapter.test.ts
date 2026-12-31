import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));
import type { CrmSession } from '../types';
import { salesforceAdapter as sf } from './adapter';

const BASE = 'https://acme.my.salesforce.com', API = `${BASE}/services/data/v66.0`;
const id = (prefix: string, n: number) => `${prefix}${String(n).padStart(12, '0')}AA${n % 10}`;
const ORG = '00D000000000001';
const SESSION: CrmSession = {
  connectionId: 'c', credentials: { access_token: 'tok-ACCESS', refresh_token: 'tok-REFRESH', login_host: 'login.salesforce.com' },
  externalAccountId: ORG, apiBase: BASE, providerOptions: { environment: 'production', create_as: 'lead' },
};
const AS_CONTACT: CrmSession = { ...SESSION, providerOptions: { environment: 'production', create_as: 'contact' } };
const PHONE = '+919876543210';
const answer = (status: number, body: unknown) => h.safeFetch.mockResolvedValueOnce({ ok: true, status, body: typeof body === 'string' ? body : JSON.stringify(body) });
const refuse = (status: number, errorCode: string) => answer(status, [{ errorCode, message: 'Asha Secretname asha@secret.example +919876543210' }]);
const found = (...rows: object[]) => answer(200, { searchRecords: rows });
const call = (n = 0) => { const [url, init] = h.safeFetch.mock.calls[n]; return { url: url as string, init, json: () => JSON.parse(init.body) }; };
const lines: unknown[] = [];

beforeEach(() => {
  h.safeFetch.mockReset();
  lines.length = 0;
  for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args); });
  for (const [k, v] of Object.entries({ CRM_SALESFORCE_ENABLED: 'true', CRM_SALESFORCE_CLIENT_ID: 'cid', CRM_SALESFORCE_CLIENT_SECRET: 'SECRET', APP_URL: 'https://app.test',
    CRM_SALESFORCE_REDIRECT_URI: '' })) vi.stubEnv(k, v);
});
afterEach(() => {
  for (const [url] of h.safeFetch.mock.calls) {
    expect(url).not.toMatch(/SECRET|tok-|VERIFIER|%40|@|9876543210/);
    expect(['login.salesforce.com', 'test.salesforce.com', 'acme.my.salesforce.com']).toContain(new URL(url).hostname);
  }
  expect(lines).toEqual([]);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const TOKEN = { access_token: 'a', refresh_token: 'r', instance_url: BASE, id: `https://login.salesforce.com/id/${ORG}AAM/005000000000001AAA`, scope: 'refresh_token api' };
const exchange = (options?: Record<string, string>) =>
  sf.exchangeCode!({ code: 'CODE', verifier: 'VERIFIER', redirectUri: 'https://app.test/cb', params: new URLSearchParams(), ...(options ? { options } : {}) });
const DESCRIBE = { objectDescribe: { createable: true }, recentItems: [{ Name: 'Somebody' }] };

describe('Salesforce sign-in', () => {
  it('takes only the two known choices', () => {
    const parse = sf.parseConnectOptions!;
    expect(parse(undefined)).toEqual({ environment: 'production', create_as: 'lead' });
    expect(parse({ environment: 'sandbox', create_as: 'contact' })).toEqual({ environment: 'sandbox', create_as: 'contact' });
    for (const bad of [null, 'x', [], { environment: 'evil.test' }, { environment: 'constructor' }, { create_as: 'Account' }, { create_as: 'lead', host: 'x' }, { environment: null }])
      expect(() => parse(bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: 'invalid_options' }));
  });
  it.each([['production', 'login.salesforce.com'], ['sandbox', 'test.salesforce.com']])('signs in at the right place for %s', async (environment, login) => {
    const url = new URL(sf.authorizeUrl!({ state: 'st', codeChallenge: 'CH', redirectUri: sf.redirectUri!(), options: { environment, create_as: 'lead' } }));
    expect(`${url.origin}${url.pathname}`).toBe(`https://${login}/services/oauth2/authorize`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code', client_id: 'cid', redirect_uri: 'https://app.test/api/integrations/crm/salesforce/callback', scope: 'api refresh_token', state: 'st',
      code_challenge: 'CH', code_challenge_method: 'S256',
    });
    answer(200, TOKEN); answer(200, DESCRIBE);
    const grant = await exchange({ environment, create_as: 'contact' });
    expect(call().url).toBe(`https://${login}/services/oauth2/token`);
    expect(Object.fromEntries(new URLSearchParams(call().init.body))).toEqual({
      grant_type: 'authorization_code', code: 'CODE', redirect_uri: 'https://app.test/cb', code_verifier: 'VERIFIER', client_id: 'cid', client_secret: 'SECRET',
    });
    expect(call(1).url).toBe(`${API}/sobjects/Contact`);
    expect(grant).toMatchObject({
      credentials: { access_token: 'a', refresh_token: 'r', login_host: login }, externalAccountId: ORG, externalLabel: 'acme', apiBase: BASE,
      scopes: ['refresh_token', 'api'], providerOptions: { environment, create_as: 'contact' },
    });
    expect(JSON.stringify(grant)).not.toContain('Somebody');
    answer(200, TOKEN);
    await sf.refresh!(grant.credentials);
    expect(call(2).url).toBe(`https://${login}/services/oauth2/token`);
  });
  it('sends nothing to an address that is not the customer organisation', async () => {
    for (const instance of ['https://evil.test', 'https://acme.my.salesforce.com.evil.test', 'http://acme.my.salesforce.com', 'https://login.salesforce.com', 'https://acme.my.salesforce.com:8443', undefined]) {
      h.safeFetch.mockClear();
      answer(200, { ...TOKEN, instance_url: instance });
      await expect(exchange()).rejects.toMatchObject({ kind: 'blocked', code: 'host_not_allowed' });
      expect(h.safeFetch).toHaveBeenCalledTimes(1);
    }
  });
  it.each([[{ refresh_token: undefined }, 'no_refresh_token'], [{ scope: 'refresh_token id' }, 'missing_scopes'], [{ id: 'https://evil.test/id/x/y' }, 'bad_answer']])(
    'refuses an answer with %j', async (over, code) => {
      answer(200, { ...TOKEN, ...over });
      await expect(exchange()).rejects.toMatchObject({ code });
      expect(h.safeFetch).toHaveBeenCalledTimes(1);
    });
  it('says clearly when the edition has no API or the person may not add records', async () => {
    const check = async (reply: () => void, code: string) => { answer(200, TOKEN); reply(); await expect(exchange()).rejects.toMatchObject({ kind: 'rejected', code }); };
    await check(() => refuse(403, 'API_DISABLED_FOR_ORG'), 'api_disabled');
    await check(() => refuse(403, 'API_CURRENTLY_DISABLED'), 'api_disabled');
    await check(() => answer(200, { objectDescribe: { createable: false } }), 'missing_permission');
    await check(() => refuse(403, 'SOMETHING_NEW'), 'missing_permission');
    await check(() => refuse(404, 'NOT_FOUND'), 'missing_permission');
  });
  it('renews with rotation and tells a withdrawn sign-in from a passing problem', async () => {
    const run = () => sf.refresh!(SESSION.credentials);
    answer(200, { ...TOKEN, refresh_token: 'rotated' });
    expect((await run()).credentials).toEqual({ access_token: 'a', refresh_token: 'rotated', login_host: 'login.salesforce.com' });
    answer(200, { access_token: 'a2', instance_url: 'https://renamed.my.salesforce.com' });
    const moved = await run();
    expect(moved).toMatchObject({ credentials: { refresh_token: 'tok-REFRESH' }, apiBase: 'https://renamed.my.salesforce.com', externalLabel: 'renamed', externalAccountId: '' });
    expect(moved.providerOptions).toBeUndefined();
    answer(200, { ...TOKEN, instance_url: 'https://evil.test' });
    await expect(run()).rejects.toMatchObject({ kind: 'blocked' });
    for (const error of ['invalid_grant', 'inactive_user', 'inactive_org']) { answer(400, { error }); await expect(run()).rejects.toMatchObject({ kind: 'auth' }); }
    for (const [status, body] of [[400, { error: 'invalid_client' }], [401, { error: 'invalid_client_id' }], [403, '<html>'], [500, {}]] as const) {
      answer(status, body);
      await expect(run()).rejects.toMatchObject({ kind: 'unavailable' });
    }
    h.safeFetch.mockResolvedValueOnce({ ok: false, error: 'timeout' });
    await expect(run()).rejects.toMatchObject({ kind: 'unavailable' });
    h.safeFetch.mockClear();
    await expect(sf.refresh!({ ...SESSION.credentials, login_host: 'evil.test' })).rejects.toMatchObject({ kind: 'blocked' });
    expect(h.safeFetch).not.toHaveBeenCalled();
  });
});

describe('Salesforce search', () => {
  const contact = (n: number, over = {}) => ({ Id: id('003', n), CreatedDate: `2026-01-0${n}T00:00:00.000+0000`, Phone: PHONE, ...over });
  const lead = (n: number, over = {}) => ({ Id: id('00Q', n), CreatedDate: `2026-01-0${n}T00:00:00.000+0000`, MobilePhone: PHONE, IsConverted: false, ConvertedContactId: null, ...over });

  it('asks with digits only and tries the national forms', async () => {
    found(); found(); found();
    expect(await sf.findByPhone(SESSION, PHONE)).toBeNull();
    expect([0, 1, 2].map((n) => call(n).json().q)).toEqual(['919876543210', '9876543210', '09876543210']);
    expect(call()).toMatchObject({ url: `${API}/parameterizedSearch`, init: { method: 'POST', headers: { Authorization: 'Bearer tok-ACCESS' } } });
    expect(call().json()).toEqual({
      q: '919876543210', in: 'PHONE', spellCorrection: false, overallLimit: 40, defaultLimit: 20,
      sobjects: [{ name: 'Contact', fields: ['Id', 'CreatedDate', 'Phone', 'MobilePhone', 'HomePhone', 'OtherPhone'] },
        { name: 'Lead', fields: ['Id', 'CreatedDate', 'Phone', 'MobilePhone', 'IsConverted', 'ConvertedContactId'] }],
    });
  });
  it('keeps to one form when the national number is too short to be sure', async () => {
    found();
    expect(await sf.findByPhone(SESSION, '+3541234567')).toBeNull();
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
  });
  it('stops at the first real match; a contact wins over a lead, then the oldest', async () => {
    found(contact(1, { Phone: '+449876543210' })); found(lead(1), contact(3, { Phone: '+91 98765 43210' }), contact(2, { Phone: null, HomePhone: '919876543210' }));
    expect(await sf.findByPhone(SESSION, PHONE)).toEqual({ object: 'contact', id: id('003', 2), several: true });
    expect(h.safeFetch).toHaveBeenCalledTimes(2);
    found(lead(4));
    expect(await sf.findByPhone(SESSION, PHONE)).toEqual({ object: 'lead', id: id('00Q', 4) });
  });
  // Without its country code the number may be somebody in another country (phoneMatch): nobody is linked, and nobody is added.
  it('reads a number typed without its country code as only a possible match, after trying every form', async () => {
    found(); found(contact(3, { Phone: '098765 43210' }), contact(2, { Phone: null, HomePhone: '9876543210' })); found();
    expect(await sf.findByPhone(SESSION, PHONE)).toBe('possible');
    expect(h.safeFetch).toHaveBeenCalledTimes(3);
    h.safeFetch.mockClear();
    found(contact(3, { Phone: '9876543210' })); found(lead(1));
    expect(await sf.findByPhone(SESSION, PHONE)).toEqual({ object: 'lead', id: id('00Q', 1) });
  });
  it('leaves hidden fields out step by step, and never reads a refusal as "nobody"', async () => {
    refuse(400, 'INVALID_FIELD'); found(); found(); found(contact(1));
    expect(await sf.findByPhone(SESSION, PHONE)).toEqual({ object: 'contact', id: id('003', 1) });
    expect(call(1).json().sobjects[0].fields).not.toContain('HomePhone');
    expect(call(1).json().sobjects).toHaveLength(2);
    expect(call(2).json().sobjects).toEqual(call(1).json().sobjects);
    h.safeFetch.mockClear();
    for (let i = 0; i < 3; i++) refuse(400, 'INVALID_TYPE');
    await expect(sf.findByPhone(AS_CONTACT, PHONE)).rejects.toMatchObject({ kind: 'rejected', code: 'field_not_found' });
    expect(call(2).json().sobjects.map((o: { name: string }) => o.name)).toEqual(['Contact']);
    for (const reply of [() => refuse(400, 'MALFORMED_SEARCH'), () => answer(200, {}), () => answer(500, ''), () => refuse(403, 'REQUEST_LIMIT_EXCEEDED')]) {
      reply();
      await expect(sf.findByPhone(SESSION, PHONE)).rejects.toThrow();
    }
  });
  it('a converted lead counts as its contact, unless that is gone', async () => {
    const converted = lead(1, { IsConverted: true, ConvertedContactId: id('003', 7) });
    found(converted); answer(200, { Id: id('003', 7), CreatedDate: '2026-01-01T00:00:00Z' });
    expect(await sf.findByPhone(SESSION, PHONE)).toEqual({ object: 'contact', id: id('003', 7) });
    expect(call(1).url).toBe(`${API}/sobjects/Contact/${id('003', 7)}?fields=Id,CreatedDate`);
    found(converted); refuse(404, 'NOT_FOUND'); found(converted, lead(2)); refuse(403, 'INSUFFICIENT_ACCESS');
    expect(await sf.findByPhone(SESSION, PHONE)).toEqual({ object: 'lead', id: id('00Q', 2) });
    found(converted); refuse(403, 'REQUEST_LIMIT_EXCEEDED');
    await expect(sf.findByPhone(SESSION, PHONE)).rejects.toMatchObject({ kind: 'rate_limited' });
    h.safeFetch.mockClear();
    found(lead(1, { IsConverted: true, ConvertedContactId: '003/../../x' })); found(); found();
    expect(await sf.findByPhone(SESSION, PHONE)).toBeNull();
    expect(h.safeFetch).toHaveBeenCalledTimes(3);
  });
  it('finds an email exactly, with every reserved character escaped', async () => {
    found({ ...contact(1), Email: 'xasha@shop.example' }, { ...lead(2), Email: ' Asha@Shop.Example ' });
    expect(await sf.findByEmail(SESSION, 'asha@shop.example')).toEqual({ object: 'lead', id: id('00Q', 2) });
    expect(call().json()).toMatchObject({ q: 'asha@shop.example', in: 'EMAIL' });
    found();
    await sf.findByEmail(SESSION, "a+b'{x}*?|&!~^\\@shop.example");
    expect(call(1).json().q).toBe("a\\+b\\'\\{x\\}\\*\\?\\|\\&\\!\\~\\^\\\\@shop.example");
    found();
    await sf.findByEmail(SESSION, 'a-b@my-shop.example');
    expect(call(2).json().q).toBe('a\\-b@my\\-shop.example');
    h.safeFetch.mockClear();
    expect(await sf.findByEmail(SESSION, '"a" OR b@shop.example')).toBeNull();
    expect(h.safeFetch).not.toHaveBeenCalled();
  });
});

describe('Salesforce records', () => {
  const created = (prefix: string) => answer(201, { id: id(prefix, 1), success: true, errors: [] });
  const VALUES = { FirstName: 'Asha', LastName: 'Rao', MobilePhone: PHONE, Email: 'a@b.example', Company: 'Shop', City: 'Pune', Size__c: '4' };

  it('adds a lead or a contact with their own fields', async () => {
    created('00Q');
    expect(await sf.createRecord(SESSION, VALUES)).toEqual({ object: 'lead', id: id('00Q', 1) });
    expect(call()).toMatchObject({ url: `${API}/sobjects/Lead`, init: { method: 'POST' } });
    expect(call().init.headers).not.toHaveProperty('Sforce-Duplicate-Rule-Header');
    expect(call().json()).toEqual(VALUES);
    created('003');
    expect(await sf.createRecord(AS_CONTACT, VALUES)).toEqual({ object: 'contact', id: id('003', 1) });
    expect(call(1).url).toBe(`${API}/sobjects/Contact`);
    expect(call(1).json()).toEqual({ FirstName: 'Asha', LastName: 'Rao', MobilePhone: PHONE, Email: 'a@b.example', MailingCity: 'Pune', Size__c: '4' });
  });
  it('fills what Salesforce requires and cuts what is too long', async () => {
    created('00Q');
    await sf.createRecord(SESSION, { FirstName: PHONE, MobilePhone: PHONE, Email: `${'a'.repeat(80)}@b.example`, City: `${'x'.repeat(39)}\u{1F600}` });
    expect(call().json()).toEqual({ LastName: PHONE, MobilePhone: PHONE, Company: '[not provided]', City: 'x'.repeat(39) });
  });
  it.each([[400, 'DUPLICATES_DETECTED', 'rejected', 'already_exists'], [400, 'REQUIRED_FIELD_MISSING', 'rejected', 'missing_required_field'],
    [400, 'FIELD_CUSTOM_VALIDATION_EXCEPTION', 'rejected', 'validation_rule'], [400, 'INVALID_FIELD', 'rejected', 'field_not_found'], [400, 'STRING_TOO_LONG', 'rejected', 'invalid_value'],
    [400, 'UNABLE_TO_LOCK_ROW', 'rate_limited', 'rate_limited'], [403, 'REQUEST_LIMIT_EXCEEDED', 'rate_limited', 'rate_limited'], [403, 'INSUFFICIENT_ACCESS_OR_READONLY', 'rejected', 'not_allowed'],
    [401, 'INVALID_SESSION_ID', 'auth', 'unauthorized'], [400, 'constructor', 'rejected', 'rejected'], [429, '', 'rate_limited', 'rate_limited'],
    [500, 'UNKNOWN_EXCEPTION', 'unavailable', 'unreachable'], [503, 'DUPLICATES_DETECTED', 'unavailable', 'unreachable'], [408, '', 'unavailable', 'unreachable']])(
    'reads %s %s as %s', async (status, code, kind, ours) => {
      refuse(status, code);
      const error = await sf.createRecord(SESSION, VALUES).catch((e: unknown) => e);
      expect(error).toMatchObject({ kind, code: ours });
      expect(`${error}${JSON.stringify(error)}`).not.toMatch(/Secretname|secret\.example|9876543210|tok-/);
    });
  it('an answer that does not say it was added is unclear', async () => {
    for (const body of ['<html>', {}, { id: id('003', 1), success: true }, { id: id('00Q', 1), success: false }, { id: '../x', success: true }]) {
      answer(201, body);
      await expect(sf.createRecord(SESSION, VALUES)).rejects.toMatchObject({ kind: 'unavailable', code: 'bad_answer' });
    }
    h.safeFetch.mockResolvedValueOnce({ ok: false, error: 'timeout' });
    await expect(sf.createRecord(SESSION, VALUES)).rejects.toMatchObject({ kind: 'unavailable', code: 'unreachable' });
  });
  it('calls nobody when the stored address or a record id is not right', async () => {
    for (const apiBase of [null, 'https://evil.test', 'https://login.salesforce.com', 'http://acme.my.salesforce.com'])
      await expect(sf.createRecord({ ...SESSION, apiBase }, VALUES)).rejects.toMatchObject({ kind: 'blocked' });
    await expect(sf.getRecord(SESSION, 'lead', '../x', [])).rejects.toMatchObject({ code: 'bad_record' });
    await expect(sf.getRecord(SESSION, 'account', id('001', 1), [])).rejects.toMatchObject({ code: 'bad_record' });
    await expect(sf.getRecord(SESSION, 'contact', id('003', 1), ['Name&x=1'])).rejects.toMatchObject({ code: 'bad_field' });
    await expect(sf.addNote(SESSION, 'lead', id('003', 1), { text: 't', at: new Date() })).rejects.toMatchObject({ code: 'bad_record' });
    expect(h.safeFetch).not.toHaveBeenCalled();
  });
  it('reads a record, of the contact once the lead is converted', async () => {
    answer(200, { IsConverted: false }); answer(200, { Title: 'Owner', NumberOfEmployees: 4, Owner: {} });
    expect(await sf.getRecord(SESSION, 'lead', id('00Q', 1), ['Title', 'NumberOfEmployees', 'Owner', 'Gone__c'])).toEqual({ Title: 'Owner', NumberOfEmployees: '4', Owner: null, Gone__c: null });
    expect(call(1).url).toBe(`${API}/sobjects/Lead/${id('00Q', 1)}?fields=Id,Title,NumberOfEmployees,Owner,Gone__c`);
    answer(200, { IsConverted: true, ConvertedContactId: id('003', 5) }); answer(200, { Title: 'x' });
    await sf.getRecord(SESSION, 'lead', id('00Q', 1), ['Title']);
    expect(call(3).url).toBe(`${API}/sobjects/Contact/${id('003', 5)}?fields=Id,Title`);
    refuse(404, 'NOT_FOUND');
    expect(await sf.getRecord(SESSION, 'contact', id('003', 1), ['Title'])).toBeNull();
  });
  it('never asks a converted lead\'s contact for the fields only a lead has', async () => {
    // The panel asks for a lead's five rows. Status and Company are not on a contact, and asking for them would refuse the whole read.
    answer(200, { IsConverted: true, ConvertedContactId: id('003', 5) });
    answer(200, { Name: 'Asha Rao', OwnerId: id('005', 1), LastActivityDate: '2026-12-01', Title: 'CEO' });
    expect(await sf.getRecord(SESSION, 'lead', id('00Q', 1), ['Name', 'OwnerId', 'Status', 'Company', 'LastActivityDate', 'Title']))
      .toEqual({ Name: 'Asha Rao', OwnerId: id('005', 1), Status: null, Company: null, LastActivityDate: '2026-12-01', Title: 'CEO' });
    expect(call(1).url).toBe(`${API}/sobjects/Contact/${id('003', 5)}?fields=Id,Name,OwnerId,LastActivityDate,Title`);
    // An open lead still gives them.
    answer(200, { IsConverted: false }); answer(200, { Status: 'Open', Company: 'Shop' });
    expect(await sf.getRecord(SESSION, 'lead', id('00Q', 1), ['Status', 'Company'])).toEqual({ Status: 'Open', Company: 'Shop' });
    expect(call(3).url).toBe(`${API}/sobjects/Lead/${id('00Q', 1)}?fields=Id,Status,Company`);
  });
  it('writes notes and calls as completed tasks', async () => {
    const at = new Date('2026-12-18T10:00:00Z');
    answer(200, { IsConverted: true, ConvertedContactId: id('003', 5) }); created('00T');
    expect(await sf.addNote(SESSION, 'lead', id('00Q', 1), { text: 'x'.repeat(40_000), at })).toEqual({ id: id('00T', 1) });
    expect(call(1).url).toBe(`${API}/sobjects/Task`);
    expect(call(1).json()).toEqual({ WhoId: id('003', 5), Subject: 'WhatsApp chat', Description: 'x'.repeat(32_000), Status: 'Completed', ActivityDate: '2026-12-18' });
    created('00T');
    await sf.logCall(SESSION, 'contact', id('003', 1), { at, direction: 'inbound', durationSeconds: 61.4, completed: false, title: 'Missed call', text: 'n' });
    expect(call(2).json()).toEqual({ WhoId: id('003', 1), Subject: 'Missed call', Description: 'n', Status: 'Completed', ActivityDate: '2026-12-18', TaskSubtype: 'Call',
      CallType: 'Inbound', CallDurationInSeconds: 61, CallDisposition: 'No answer' });
  });
  it('lists only fields we can fill, and says when there are too many', async () => {
    const field = (name: string, over = {}) => ({ name, label: name.toUpperCase(), type: 'string', createable: true, calculated: false, deprecatedAndHidden: false, ...over });
    answer(200, { fields: [field('b__c', { type: 'url' }), field('a__c'), field('City'), field('MailingCity'), field('c__c', { createable: false }), field('d__c', { calculated: true }),
      field('e__c', { type: 'picklist' }), field('f__c', { type: 'double' }), field('g__c', { deprecatedAndHidden: true }), field('h__c', { type: 'email' }), field('bad name'), field('OwnerId', { type: 'reference' })] });
    expect(await sf.listFields(AS_CONTACT)).toEqual([{ name: 'a__c', label: 'A__C', type: 'text' }, { name: 'b__c', label: 'B__C', type: 'text' }]);
    expect(call().url).toBe(`${API}/sobjects/Contact/describe`);
    expect(h.safeFetch.mock.calls[0][2].maxBytes).toBe(4 * 1024 * 1024);
    h.safeFetch.mockResolvedValueOnce({ ok: false, error: 'too_large' });
    await expect(sf.listFields(SESSION)).rejects.toMatchObject({ code: 'too_many_fields' });
  });
  it('offers to show only fields that both a lead and a contact have, whatever new people become', async () => {
    const field = (name: string, over = {}) => ({ name, label: name.toUpperCase(), type: 'string', createable: false, deprecatedAndHidden: false, ...over });
    for (const session of [SESSION, AS_CONTACT]) {
      h.safeFetch.mockReset();
      answer(200, { fields: [field('Title'), field('Status', { type: 'picklist' }), field('Company'), field('Both__c', { type: 'double' }), field('Address', { type: 'address' }),
        field('Old__c', { deprecatedAndHidden: true }), field('bad name'), field('Id', { type: 'id' }), field('OwnerId', { type: 'reference' })] });
      answer(200, { fields: [field('Title'), field('Both__c'), field('Address'), field('Old__c'), field('bad name'), field('AssistantName'), field('Id', { type: 'id' }), field('OwnerId', { type: 'reference' })] });
      expect(await sf.listFields(session, 'display')).toEqual([{ name: 'Both__c', label: 'BOTH__C', type: 'text' }, { name: 'Title', label: 'TITLE', type: 'text' }]);
      expect([call(0).url, call(1).url]).toEqual([`${API}/sobjects/Lead/describe`, `${API}/sobjects/Contact/describe`]);
    }
  });
  it('links to a record of the organisation only', () => {
    const url = (externalLabel: string | undefined, object = 'lead', record = id('00Q', 1)) => sf.recordUrl({ externalAccountId: ORG, externalLabel }, object, record);
    expect(url('acme--uat.sandbox')).toBe(`https://acme--uat.sandbox.my.salesforce.com/lightning/r/Lead/${id('00Q', 1)}/view`);
    expect(url('acme', 'contact', id('003', 2))).toBe(`${BASE}/lightning/r/Contact/${id('003', 2)}/view`);
    for (const bad of [url(undefined), url('evil.test/x'), url('acme', 'contact'), url('acme', 'lead', 'javascript:1'), url('acme', 'account')]) expect(bad).toBeNull();
  });
});

describe('Salesforce chat-link field (v2.1-k)', () => {
  const LINK = { Bodhinox_Chat__c: 'https://app.test/inbox/open?phone=919876543210' };
  it('patches a contact, and a 204 is success', async () => {
    answer(204, '');
    await sf.updateRecord(SESSION, 'contact', id('003', 1), LINK);
    expect(call().init.method).toBe('PATCH');
    expect(call().url).toBe(`${API}/sobjects/Contact/${id('003', 1)}`);
    expect(call().json()).toEqual(LINK);
  });
  it('a converted lead patches its contact', async () => {
    answer(200, { IsConverted: true, ConvertedContactId: id('003', 5) }); answer(204, '');
    await sf.updateRecord(SESSION, 'lead', id('00Q', 1), LINK);
    expect(call(1).init.method).toBe('PATCH');
    expect(call(1).url).toBe(`${API}/sobjects/Contact/${id('003', 5)}`);
  });
  it('refuses a bad field name before any call, and maps a refusal', async () => {
    await expect(sf.updateRecord(SESSION, 'contact', id('003', 1), { 'bad name': 'x' })).rejects.toMatchObject({ kind: 'rejected', code: 'bad_field' });
    expect(h.safeFetch).not.toHaveBeenCalled();
    refuse(400, 'INVALID_FIELD');
    await expect(sf.updateRecord(SESSION, 'contact', id('003', 1), LINK)).rejects.toMatchObject({ kind: 'rejected' });
  });
  it('left-b: a contact has no Company and calls its city MailingCity; a lead keeps both; nothing left means no call', async () => {
    const values = { Company: 'Rao & Co', City: 'Pune', LastName: 'x'.repeat(100) };
    answer(204, '');
    await sf.updateRecord(SESSION, 'contact', id('003', 1), values);
    expect(call().json()).toEqual({ MailingCity: 'Pune', LastName: 'x'.repeat(80) });
    answer(200, { IsConverted: false }); answer(204, '');
    await sf.updateRecord(SESSION, 'lead', id('00Q', 1), { Company: 'Rao & Co', City: 'Pune' });
    expect(call(2).json()).toEqual({ Company: 'Rao & Co', City: 'Pune' });
    const calls = h.safeFetch.mock.calls.length;
    await sf.updateRecord(SESSION, 'contact', id('003', 1), { Company: 'Rao & Co' });
    expect(h.safeFetch.mock.calls.length).toBe(calls);
  });
});

describe('Salesforce fields for the AI (v3.4-e)', () => {
  const field = (name: string, over = {}) => ({ name, label: name.toUpperCase(), type: 'string', updateable: true, calculated: false, deprecatedAndHidden: false, ...over });
  const option = (value: string, label = value, active = true) => ({ value, label, active, defaultValue: false, validFor: null });
  const pick = (name: string, ...picklistValues: object[]) => field(name, { type: 'picklist', dependentPicklist: false, picklistValues });
  const list = async (leads: object[], contacts: object[] = []) => {
    answer(200, { fields: leads }); answer(200, { fields: contacts });
    return sf.listFields(SESSION, 'ai');
  };
  it('offers writable text, picklist and date fields of leads and contacts, each with the records that have it', async () => {
    expect(await list(
      [field('A__c', { type: 'textarea' }), field('B__c', { type: 'date' }), pick('C__c', option('hot', 'Hot!'), option('old', 'Old', false), option('lead')), pick('Status', option('Open')), field('Mixed__c')],
      [field('B__c', { type: 'date' }), pick('C__c', option('hot', 'Hot!')), pick('CurrencyIsoCode', option('INR')), field('Mixed__c', { type: 'date' })],
    )).toEqual([
      { name: 'A__c', label: 'A__C', type: 'text', objects: ['lead'] }, { name: 'B__c', label: 'B__C', type: 'date', objects: ['lead', 'contact'] },
      { name: 'C__c', label: 'C__C', type: 'choice', objects: ['lead', 'contact'], options: [{ value: 'hot', label: 'Hot!' }] },
      { name: 'CurrencyIsoCode', label: 'CURRENCYISOCODE', type: 'choice', objects: ['contact'], options: [{ value: 'INR', label: 'INR' }], staffOnly: 'money' },
      { name: 'Status', label: 'STATUS', type: 'choice', objects: ['lead'], options: [{ value: 'Open', label: 'Open' }], staffOnly: 'stage' },
    ]);
    expect([call(0).url, call(1).url]).toEqual([`${API}/sobjects/Lead/describe`, `${API}/sobjects/Contact/describe`]);
  });
  it.each([
    ['not updateable', { updateable: false }], ['calculated', { calculated: true }], ['hidden', { deprecatedAndHidden: true }], ['multi-select', { type: 'multipicklist', picklistValues: [option('a')] }],
    ['a dependent picklist', { type: 'picklist', dependentPicklist: true, picklistValues: [option('a')] }], ['a choice without active options', { type: 'picklist', picklistValues: [option('a', 'A', false)] }],
    ['an owner', { name: 'OwnerId', type: 'reference' }], ['a number', { type: 'double' }], ['money', { type: 'currency' }], ['a date with a time', { type: 'datetime' }], ['an email', { type: 'email' }],
    ['a core detail', { name: 'Company' }], ['a contact\'s city', { name: 'MailingCity' }], ['a bad name', { name: 'bad name' }],
  ])('refuses %s', async (_, over) => {
    expect(await list([field('X__c', over)])).toEqual([]);
  });
  it('sends a picklist value and a date as yyyy-MM-dd', async () => {
    answer(204, '');
    await sf.updateRecord(SESSION, 'contact', id('003', 1), { Level__c: 'hot', Renewal__c: '2027-04-22' });
    expect(call().json()).toEqual({ Level__c: 'hot', Renewal__c: '2027-04-22' });
  });
});
