import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));
import { definitelyNotSent, type CrmError } from '../types';
import { leadsquaredAdapter as lsq } from './adapter';

const ACCESS = 'u$rACCESSKEY01', SECRET = 'SECRETKEY0001';
const API = 'https://api-in21.leadsquared.com/v2/';
const session = (activityCode = '') => ({
  connectionId: 'c', credentials: { accessKey: ACCESS, secretKey: SECRET, activityCode }, externalAccountId: '4242', apiBase: 'https://api-in21.leadsquared.com',
});
const ID = '2aa13b0c-0731-11f1-ad41-02975fe78883', ID2 = '2aa13b0c-0731-11f1-ad41-02975fe78884';
const PHONE = '+919876543210';
const answer = (status: number, body: unknown) => h.safeFetch.mockResolvedValueOnce({ ok: true, status, body: typeof body === 'string' ? body : JSON.stringify(body) });
const lost = (error = 'timeout') => h.safeFetch.mockResolvedValueOnce({ ok: false, error });
const call = (n = 0) => { const [url, init, options] = h.safeFetch.mock.calls[n]; return { url: url as string, init, options, json: () => JSON.parse(init.body) }; };
const paths = () => h.safeFetch.mock.calls.map(([url]) => new URL(url).pathname.replaceAll('/v2/', ''));
const refusal = (name: string) => ({ Status: 'Error', ExceptionType: name, ExceptionMessage: `${PHONE} asha@secret.example` });
const USER = { OrgId: '4242', OrgDisplayName: 'Asha Homes', SessionId: 'SESSION-SECRET', LSQCommonServiceURLs: { api: 'api-in21.leadsquared.com' } };
const KEYS = { host: 'api-in21.leadsquared.com', access_key: ACCESS, secret_key: SECRET };
const CREATED = { Status: 'Success', Message: { Id: ID } };

let lines: unknown[] = [], thrown: unknown[] = [];
const failure = async (work: Promise<unknown>) => {
  const error = await work.then(() => { throw new Error('should have failed'); }, (e: CrmError) => e);
  thrown.push(String(error), (error as Error).stack, JSON.stringify(error));
  return error;
};
beforeEach(() => {
  h.safeFetch.mockReset(); lines = []; thrown = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args); });
});
afterEach(() => {
  for (const [url, init] of h.safeFetch.mock.calls) {
    // The keys are in the two headers and nowhere else; an email is never in the address.
    expect(new URL(url).hostname).toMatch(/^api-(in21|us11)\.leadsquared\.com$/);
    expect(`${url}${init.body ?? ''}`).not.toMatch(/ACCESSKEY|SECRETKEY|accessKey|secretKey/);
    expect(url).not.toMatch(/@|%40/);
    expect(init.headers).toMatchObject({ 'x-LSQ-AccessKey': ACCESS, 'x-LSQ-SecretKey': SECRET });
  }
  expect(JSON.stringify([lines, thrown])).not.toMatch(/ACCESSKEY|SECRETKEY|9876543210|secret\.example|Asha|https:\/\//);
  vi.restoreAllMocks();
});

describe('LeadSquared connect', () => {
  it('tests the keys and keeps only what is needed', async () => {
    answer(200, USER);
    expect(await lsq.connectWithKeys!(KEYS)).toEqual({
      credentials: { accessKey: ACCESS, secretKey: SECRET, activityCode: '' }, expiresAt: null, externalAccountId: '4242', externalLabel: 'Asha Homes',
      apiBase: 'https://api-in21.leadsquared.com', scopes: [],
    });
    expect(paths()).toEqual(['Authentication.svc/UserByAccessKey.Get']);
  });
  it('moves to the region the account is in and checks the activity code there', async () => {
    answer(200, USER);
    answer(200, { ID, Name: 'Call', Fields: [{ SchemaName: 'mx_Custom_1', IsMandatory: false }] });
    const grant = await lsq.connectWithKeys!({ ...KEYS, host: 'https://api-us11.leadsquared.com/v2/', activity_code: '205' });
    expect(grant).toMatchObject({ apiBase: 'https://api-in21.leadsquared.com', credentials: { activityCode: '205' } });
    expect(call(0).url).toBe('https://api-us11.leadsquared.com/v2/Authentication.svc/UserByAccessKey.Get');
    expect(call(1).url).toBe(`${API}ProspectActivity.svc/CustomActivity/GetActivitySetting?code=205`);
  });
  it('keeps the pasted host when the answer names none, and the account id when it has no name', async () => {
    answer(200, { OrgId: '4242' });
    expect(await lsq.connectWithKeys!(KEYS)).toMatchObject({ apiBase: 'https://api-in21.leadsquared.com', externalLabel: '4242' });
  });
  it.each([
    [{ ...KEYS, host: 'evil.test' }, 'invalid_host'], [{ ...KEYS, host: undefined }, 'invalid_host'], [{ ...KEYS, access_key: 'short' }, 'invalid_keys'],
    [{ ...KEYS, secret_key: 'SECRETKEY\r\nX: 1' }, 'invalid_keys'], [{ ...KEYS, activity_code: 'abc' }, 'invalid_activity_code'],
    [{ ...KEYS, more: 1 }, 'invalid_request'], [null, 'invalid_request'],
  ])('refuses %j before any call', async (input, code) => {
    expect(await failure(lsq.connectWithKeys!(input))).toMatchObject({ kind: 'rejected', code });
    expect(h.safeFetch).not.toHaveBeenCalled();
  });
  it.each([
    [401, {}, 'invalid_keys'], [403, {}, 'no_permission'], [200, { ...USER, OrgId: undefined }, 'unexpected_answer'], [200, [], 'unexpected_answer'],
    [200, { ...USER, LSQCommonServiceURLs: { api: 'api.evil.test' } }, 'invalid_host'], [200, '<html>', 'bad_answer'], [502, '', 'unreachable'],
    [400, {}, 'unexpected_answer'], [404, {}, 'unexpected_answer'],
  ])('a %i answer %j is refused as %s, with no second call', async (status, body, code) => {
    answer(status, body);
    expect(await failure(lsq.connectWithKeys!({ ...KEYS, activity_code: '205' }))).toMatchObject({ code });
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
  });
  it.each([
    [500, refusal('MXWhatever'), 'invalid_activity_code'], [404, {}, 'invalid_activity_code'], [200, {}, 'invalid_activity_code'],
    [200, { ID, Fields: [{ IsMandatory: true }] }, 'activity_required_fields'], [403, {}, 'no_permission'], [503, '', 'unreachable'],
  ])('an activity answer %i %j is refused as %s', async (status, body, code) => {
    answer(200, USER); answer(status, body);
    expect(await failure(lsq.connectWithKeys!({ ...KEYS, activity_code: '205' }))).toMatchObject({ code });
  });
});

describe('LeadSquared lookup', () => {
  it('sends digits only, and the national number only after an empty answer', async () => {
    answer(200, [{ ProspectID: ID, Phone: '+91-9876543210', Mobile: null }]);
    expect(await lsq.findByPhone(session(), PHONE)).toEqual({ object: 'lead', id: ID });
    expect(call().url).toBe(`${API}LeadManagement.svc/RetrieveLeadByPhoneNumber?phone=919876543210`);
    answer(200, []); answer(200, [{ ProspectID: ID, Phone: '', Mobile: '919876543210' }]);
    expect(await lsq.findByPhone(session(), PHONE)).toEqual({ object: 'lead', id: ID });
    expect(call(2).url).toMatch(/\?phone=9876543210$/);
    // Without its country code the number may be somebody in another country (phoneMatch): nobody is linked, and nobody is added.
    answer(200, []); answer(200, [{ ProspectID: ID, Phone: '', Mobile: '9876543210' }]);
    expect(await lsq.findByPhone(session(), PHONE)).toBe('possible');
  });
  it("never links another country's number, a bad id or nothing", async () => {
    answer(200, [{ ProspectID: ID, Phone: '+1-9876543210' }]);
    expect(await lsq.findByPhone(session(), PHONE)).toBeNull();
    answer(200, [{ ProspectID: '7', Phone: PHONE }]);
    expect(await lsq.findByPhone(session(), PHONE)).toBeNull();
    answer(200, []); answer(200, []);
    expect(await lsq.findByPhone(session(), PHONE)).toBeNull();
    answer(200, { Status: 'Error' });
    expect(await failure(lsq.findByPhone(session(), PHONE))).toMatchObject({ kind: 'unavailable' });
  });
  it('looks an email up in the body; only the same address counts and the oldest wins', async () => {
    answer(200, [{ ProspectID: ID2, EmailAddress: 'Asha@Secret.example', CreatedOn: '2026-05-01 00:00:00.000' }, { ProspectID: ID, EmailAddress: 'asha@secret.example', CreatedOn: '2025-05-01 00:00:00.000' },
      { ProspectID: ID, EmailAddress: 'xasha@secret.example', CreatedOn: '2020-05-01 00:00:00.000' }]);
    expect(await lsq.findByEmail(session(), 'asha@secret.example')).toEqual({ object: 'lead', id: ID, several: true });
    expect(call().url).toBe(`${API}LeadManagement.svc/Leads.Get`);
    expect(call().json().Parameter).toEqual({ LookupName: 'EmailAddress', LookupValue: 'asha@secret.example', SqlOperator: '=' });
    answer(200, [{ ProspectID: ID, EmailAddress: 'other@secret.example' }]);
    expect(await lsq.findByEmail(session(), 'asha@secret.example')).toBeNull();
  });
});

describe('LeadSquared create', () => {
  const create = () => lsq.createRecord(session(), { FirstName: 'Asha', LastName: '', Phone: PHONE, EmailAddress: 'asha@secret.example', Company: 'x'.repeat(200), mx_Size: '4' });
  it('makes one lead with Lead.Create, never a capture', async () => {
    answer(200, CREATED);
    expect(await create()).toEqual({ object: 'lead', id: ID });
    expect(paths()).toEqual(['LeadManagement.svc/Lead.Create']);
    expect(call().init.method).toBe('POST');
    expect(call().json()).toEqual([{ Attribute: 'FirstName', Value: 'Asha' }, { Attribute: 'Phone', Value: '+91-9876543210' }, { Attribute: 'EmailAddress', Value: 'asha@secret.example' },
      { Attribute: 'Company', Value: 'x'.repeat(100) }, { Attribute: 'mx_Size', Value: '4' }]);
  });
  it.each([
    [500, refusal('MXDuplicateEntryException'), 'already_exists'], [500, refusal('MXMandatoryAttributeMissingException'), 'missing_required_field'],
    [400, {}, 'invalid_value'], [403, {}, 'not_allowed'], [429, {}, 'rate_limited'], [401, {}, 'invalid_keys'],
  ])('a %i answer %j is a definite no: %s', async (status, body, code) => {
    answer(status, body);
    const error = await failure(create());
    expect(error).toMatchObject({ code });
    expect(definitelyNotSent(error as CrmError)).toBe(true);
  });
  it('everything else is unclear, and is tried once only', async () => {
    const unclear: [number, unknown][] = [[500, refusal('MXSomethingElse')], [500, refusal('constructor')], [500, 'MXDuplicateEntryException'], [502, refusal('MXDuplicateEntryException')], [200, '<html>'],
      [200, refusal('MXDuplicateEntryException')], [200, { Status: 'Success', Message: { Id: '7' } }], [200, { Message: { Id: ID } }], [302, '']];
    for (const [status, body] of unclear) {
      h.safeFetch.mockClear(); answer(status, body);
      const error = await failure(create());
      expect(error, JSON.stringify([status, body])).toMatchObject({ kind: 'unavailable' });
      expect(definitelyNotSent(error as CrmError)).toBe(false);
      expect(h.safeFetch).toHaveBeenCalledTimes(1);
    }
    for (const reason of ['timeout', 'network', 'too_large']) { lost(reason); expect(await failure(create())).toMatchObject({ kind: 'unavailable' }); }
  });
  it('never calls a host that is not LeadSquared', async () => {
    for (const apiBase of [null, 'https://api.leadsquared.com.evil.test', 'http://api-in21.leadsquared.com'])
      expect(await failure(lsq.createRecord({ ...session(), apiBase }, { Phone: PHONE }))).toMatchObject({ kind: 'blocked' });
    expect(h.safeFetch).not.toHaveBeenCalled();
  });
});

describe('LeadSquared, the rest', () => {
  it('offers writable custom text and number fields only', async () => {
    const f = (SchemaName: string, DataType: string, over = {}) => ({ SchemaName, DisplayName: `${SchemaName}!`, DataType, ...over });
    answer(200, [f('mx_Size', 'Number'), f('mx_Area', 'Text'), f('mx_City', 'Text'), f('FirstName', 'Text'), f('mx_Pick', 'Select'), f('mx_R', 'Text', { IsReadOnly: true }),
      f('mx_E', 'Text', { IsEncrypted: true }), f('mx_D', 'String', { IsDerived: true }), f('mx_bad-name', 'Text')]);
    expect(await lsq.listFields(session())).toEqual([{ name: 'mx_Area', label: 'mx_Area!', type: 'text' }, { name: 'mx_Size', label: 'mx_Size!', type: 'number' }]);
    expect(call().options.maxBytes).toBe(1024 * 1024);
  });
  it('reads only the fields asked for', async () => {
    answer(200, [{ ProspectID: ID, OwnerIdName: 'Ravi', ProspectStage: null, Phone: PHONE }]);
    expect(await lsq.getRecord(session(), 'lead', ID, ['OwnerIdName', 'ProspectStage'])).toEqual({ OwnerIdName: 'Ravi', ProspectStage: null });
    answer(200, []);
    expect(await lsq.getRecord(session(), 'lead', ID, ['OwnerIdName'])).toBeNull();
    expect(await failure(lsq.getRecord(session(), 'lead', '7&x=1', []))).toMatchObject({ code: 'bad_record' });
    expect(await failure(lsq.getRecord(session(), 'contact', ID, []))).toMatchObject({ code: 'bad_record' });
  });
  it('a note is one write; a call is one activity with a code and one note without', async () => {
    const at = new Date('2026-12-18T05:06:07.890Z');
    const phoneCall = { at, direction: 'inbound' as const, durationSeconds: 60, completed: true, title: 'Call', text: 'Spoke' };
    answer(200, { Status: 'Success', Message: { Id: ID2 } });
    expect(await lsq.addNote(session(), 'lead', ID, { text: 'Hello', at })).toEqual({ id: ID2 });
    expect(call().json()).toEqual({ RelatedProspectId: ID, Note: 'Hello' });
    answer(200, { Status: 'Success', Message: { Id: ID2 } });
    await lsq.logCall(session('205'), 'lead', ID, phoneCall);
    expect(call(1).json()).toEqual({ RelatedProspectId: ID, ActivityEvent: 205, ActivityNote: 'Call\nSpoke', ActivityDateTime: '2026-12-18 05:06:07' });
    answer(200, { Status: 'Success', Message: { Id: ID2 } });
    const { logCall } = lsq; // Works detached too.
    await logCall(session(), 'lead', ID, phoneCall);
    expect(paths()).toEqual(['LeadManagement.svc/CreateNote', 'ProspectActivity.svc/Create', 'LeadManagement.svc/CreateNote']);
  });
  it('opens a record on the web host of its region', () => {
    const url = (apiBase: string | null, id = ID, object = 'lead') => lsq.recordUrl({ externalAccountId: '4242', apiBase }, object, id);
    const IN21 = 'https://api-in21.leadsquared.com';
    expect(url(IN21)).toBe(`https://in21.leadsquared.com/LeadManagement/LeadDetails?LeadID=${ID}`);
    for (const none of [url('https://api.leadsquared.com'), url('https://evil.test'), url(null), url(IN21, '7'), url(IN21, ID, 'contact')]) expect(none).toBeNull();
  });
  it('has no sign-in page', () => {
    expect(() => lsq.stateSecret()).toThrow('not_available');
    expect([lsq.authorizeUrl, lsq.exchangeCode, lsq.refresh]).toEqual([undefined, undefined, undefined]);
  });
});

describe('LeadSquared chat-link field (v2.1-k)', () => {
  const LINK = { mx_Bodhinox_Chat: 'https://app.test/inbox/open?phone=919876543210' };
  it('updates the lead by its id with attribute pairs', async () => {
    answer(200, { Status: 'Success', Message: { AffectedRows: 1 } });
    await lsq.updateRecord(session(), 'lead', ID, LINK);
    const url = new URL(call().url);
    expect(url.pathname.endsWith('/v2/LeadManagement.svc/Lead.Update')).toBe(true);
    expect(url.searchParams.get('leadId')).toBe(ID);
    expect(call().init.method).toBe('POST');
    expect(call().json()).toEqual([{ Attribute: 'mx_Bodhinox_Chat', Value: LINK.mx_Bodhinox_Chat }]);
  });
  it('an answer without Success is unclear; a bad record is refused before any call', async () => {
    answer(200, { Status: 'Pending' });
    await expect(lsq.updateRecord(session(), 'lead', ID, LINK)).rejects.toMatchObject({ kind: 'unavailable', code: 'bad_answer' });
    answer(400, { Status: 'Error', ExceptionMessage: 'private words' });
    await expect(lsq.updateRecord(session(), 'lead', ID, LINK)).rejects.toMatchObject({ kind: 'rejected', code: 'invalid_value' });
    const calls = h.safeFetch.mock.calls.length;
    await expect(lsq.updateRecord(session(), 'contact', ID, LINK)).rejects.toMatchObject({ kind: 'rejected' });
    expect(h.safeFetch.mock.calls.length).toBe(calls);
  });
  it('left-b: a changed number is written the way a new lead has it', async () => {
    answer(200, { Status: 'Success' });
    await lsq.updateRecord(session(), 'lead', ID, { Phone: '+919876543210' });
    expect(call().json()).toEqual([{ Attribute: 'Phone', Value: '+91-9876543210' }]);
  });
});

describe('LeadSquared fields for the AI (v3.4-e)', () => {
  const f = (SchemaName: string, DataType: string, over = {}) => ({ SchemaName, DisplayName: `${SchemaName}!`, DataType, IsVisible: true, LockAfterCreate: 0, ParentField: '', ...over });
  const pick = (name: string, over = {}) => f(name, 'Select', { RenderTypeTextValue: 'Dropdown', Options: [{ Value: '' }, { Value: 'Hot' }, { Value: 'Cold' }], ...over });
  it('offers writable custom text, number and dropdown fields, and asks for the options', async () => {
    answer(200, [f('mx_A', 'Text'), f('mx_B', 'Number'), pick('mx_C'), pick('mx_Loan_Status', { RenderTypeTextValue: 'SearchableDropdown' }), f('mx_Monthly_Budget', 'Text')]);
    const options = [{ value: 'Hot', label: 'Hot' }, { value: 'Cold', label: 'Cold' }], objects = ['lead'];
    expect(await lsq.listFields(session(), 'ai')).toEqual([
      { name: 'mx_A', label: 'mx_A!', type: 'text', objects }, { name: 'mx_B', label: 'mx_B!', type: 'number', objects }, { name: 'mx_C', label: 'mx_C!', type: 'choice', objects, options },
      { name: 'mx_Loan_Status', label: 'mx_Loan_Status!', type: 'choice', objects, options, staffOnly: 'stage' },
      { name: 'mx_Monthly_Budget', label: 'mx_Monthly_Budget!', type: 'text', objects, staffOnly: 'money' },
    ]);
    expect(call().url).not.toContain('excludeOptionSets');
    expect(call().options.maxBytes).toBe(4 * 1024 * 1024);
  });
  it.each([
    ['read-only', f('mx_X', 'Text', { IsReadOnly: true })], ['encrypted', f('mx_X', 'Text', { IsEncrypted: true })], ['derived', f('mx_X', 'Text', { IsDerived: true })], ['hidden', f('mx_X', 'Text', { IsVisible: false })],
    ['locked after it is made', f('mx_X', 'Text', { LockAfterCreate: 1 })], ['multi-select', pick('mx_X', { RenderTypeTextValue: 'MultiSelect' })], ['several values', pick('mx_X', { AllowMultiple: true })],
    ['a dropdown that hangs on another field', pick('mx_X', { ParentField: 'mx_Y' })], ['a choice without options', pick('mx_X', { Options: [{ Value: '' }] })],
    ['a date', f('mx_X', 'Date', { RenderTypeTextValue: 'Date' })], ['a user', f('mx_X', 'ActiveUsers')], ['the owner', f('OwnerId', 'Text')], ['the lead stage', pick('ProspectStage')], ['the city', f('mx_City', 'Text')],
  ])('refuses %s', async (_, field) => {
    answer(200, [field]);
    expect(await lsq.listFields(session(), 'ai')).toEqual([]);
  });
  it('the list for a custom field is as before: no dropdowns, and asked for without options', async () => {
    answer(200, [f('mx_A', 'Text'), pick('mx_C')]);
    expect(await lsq.listFields(session(), 'map')).toEqual([{ name: 'mx_A', label: 'mx_A!', type: 'text' }]);
    expect(call().url).toContain('excludeOptionSets=1');
  });
  it('sends a dropdown value as it is in the options', async () => {
    answer(200, { Status: 'Success', Message: { AffectedRows: 1 } });
    await lsq.updateRecord(session(), 'lead', ID, { mx_C: 'Hot' });
    expect(call().json()).toEqual([{ Attribute: 'mx_C', Value: 'Hot' }]);
  });
});
