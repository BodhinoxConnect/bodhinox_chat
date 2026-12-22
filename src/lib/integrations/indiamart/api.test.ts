import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));
import {
  classifyIndiamartAnswer, fetchIndiamartLeads, formatIstStamp, indiamartKeyFingerprint, indiamartUrl, nextPullDelayMs, parseIndiamartKey, parseIndiamartLead,
} from './api';

const KEY = 'mRy1F7ps53/JSvei4XGO7l+Oo1vBmjVnXg==';
const raw = (patch: Record<string, unknown> = {}) => ({
  UNIQUE_QUERY_ID: '2012487827', QUERY_TYPE: 'W', QUERY_TIME: '2026-12-01 15:50:00', SENDER_NAME: 'Arun  Kumar', SENDER_MOBILE: '+91-9999999999',
  SENDER_EMAIL: 'arun@example.com', SENDER_COMPANY: 'Arun Industries', SENDER_CITY: 'New Delhi', SENDER_STATE: 'Delhi', SENDER_COUNTRY_ISO: 'IN',
  SUBJECT: 'Requirement for Dye', QUERY_PRODUCT_NAME: 'Dye', QUERY_MESSAGE: 'I need dye<br>Quantity: 10', ...patch,
});
beforeEach(() => {
  h.safeFetch.mockReset();
  vi.useFakeTimers({ now: Date.parse('2026-12-01T12:00:00Z'), toFake: ['Date'] });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('IndiaMART key and address', () => {
  it('accepts a pasted key and refuses what cannot be one', () => {
    expect(parseIndiamartKey(`  ${KEY}\n`)).toBe(KEY);
    for (const bad of ['', 'short', 'has space in the key 123', `${KEY}&x=1`, 'a'.repeat(201), 42, null]) expect(parseIndiamartKey(bad)).toBeNull();
    expect(indiamartKeyFingerprint(KEY)).toMatch(/^[0-9a-f]{64}$/);
  });
  it('writes Indian time without a space before the hour, over midnight and new year too', () => {
    expect(formatIstStamp(new Date('2022-01-01T10:20:00Z'))).toBe('01-Jan-202215:50:00');
    expect(formatIstStamp(new Date('2026-03-04T18:30:00Z'))).toBe('05-Mar-202600:00:00');
    expect(formatIstStamp(new Date('2026-12-31T19:00:05Z'))).toBe('01-Jan-202700:30:05');
  });
  it('encodes the key in the address', () => {
    const url = indiamartUrl(KEY, new Date('2022-01-01T10:20:00Z'), new Date('2022-01-01T10:30:00Z'));
    expect(url).toContain('https://mapi.indiamart.com/wservce/crm/crmListing/v2/?glusr_crm_key=mRy1F7ps53%2FJSvei4XGO7l%2BOo1vBmjVnXg%3D%3D&start_time=01-Jan-202215:50:00');
    expect(new URL(url).searchParams.get('glusr_crm_key')).toBe(KEY);
    expect(new URL(url).searchParams.get('end_time')).toBe('01-Jan-202216:00:00');
  });
});

describe('classifyIndiamartAnswer', () => {
  it.each([
    [200, { CODE: 200, RESPONSE: [] }, 'leads'], [200, { CODE: '200', RESPONSE: [] }, 'leads'], [200, { CODE: 200 }, 'retry'],
    [200, { CODE: 204, RESPONSE: [] }, 'empty'], [200, { CODE: '401' }, 'key_invalid'], [200, { CODE: 403 }, 'key_invalid'],
    [200, { CODE: 429, MESSAGE: 'It is advised to hit this API once in every 5 minutes' }, 'throttled'],
    [200, { CODE: 429, MESSAGE: 'Too Many  Requests' }, 'blocked'], [429, { APP_AUTH_FAILURE_CODE: 429 }, 'blocked'],
    [200, { CODE: 400 }, 'bad_request'], [200, { CODE: 500 }, 'retry'], [200, { CODE: 'odd', RESPONSE: [] }, 'leads'],
  ])('HTTP %i %j is %s', (status, body, kind) => expect(classifyIndiamartAnswer(status, JSON.stringify(body))).toBe(kind));
  it.each([[200, '<html>', 'retry'], [429, '', 'throttled'], [401, '', 'key_invalid'], [403, '', 'retry'], [403, '<html>Forbidden', 'retry'], [403, '{"CODE":403}', 'key_invalid'], [503, 'down', 'retry'], [204, '', 'empty'], [302, '', 'retry']])(
    'HTTP %i with %j is %s', (status, body, kind) => expect(classifyIndiamartAnswer(status, body)).toBe(kind));
});

describe('parseIndiamartLead', () => {
  it('reads an enquiry', () => {
    expect(parseIndiamartLead(raw())).toEqual({
      uniqueQueryId: '2012487827', queryType: 'W', queryTime: new Date('2026-12-01T10:20:00Z'), name: 'Arun Kumar', phone: '919999999999',
      email: 'arun@example.com', company: 'Arun Industries', city: 'New Delhi', state: 'Delhi', countryIso: 'IN', subject: 'Requirement for Dye',
      product: 'Dye', message: 'I need dye\nQuantity: 10',
    });
    expect(parseIndiamartLead(raw({ UNIQUE_QUERY_ID: 77 }))?.uniqueQueryId).toBe('77');
  });
  it('drops one without a usable id', () => {
    for (const bad of [null, [], 'x', raw({ UNIQUE_QUERY_ID: undefined }), raw({ UNIQUE_QUERY_ID: "1'; --" }), raw({ UNIQUE_QUERY_ID: '9'.repeat(65) })])
      expect(parseIndiamartLead(bad)).toBeNull();
  });
  it('leaves empty what is missing, wrong or the placeholder name', () => {
    const lead = parseIndiamartLead({ UNIQUE_QUERY_ID: '1', SENDER_NAME: 'IndiaMART Buyer', SENDER_EMAIL: 'nope', SENDER_COUNTRY_ISO: 'India', QUERY_TYPE: '1' })!;
    expect(Object.entries(lead).filter(([, value]) => value !== null).map(([key]) => key)).toEqual(['uniqueQueryId']);
  });
  it('takes a number without a country code only for a buyer in India', () => {
    expect(parseIndiamartLead(raw({ SENDER_MOBILE: '9876543210' }))?.phone).toBe('919876543210');
    expect(parseIndiamartLead(raw({ SENDER_MOBILE: 9876543210 }))?.phone).toBe('919876543210');
    expect(parseIndiamartLead(raw({ SENDER_MOBILE: '9876543210', SENDER_COUNTRY_ISO: 'AE' }))?.phone).toBeNull();
    expect(parseIndiamartLead(raw({ SENDER_MOBILE: '12345' }))?.phone).toBeNull();
  });
  it('drops an email with a control character, which the database would refuse', () => {
    for (const SENDER_EMAIL of ['a\u0000b@c.in', 'a@c\u0007.in']) expect(parseIndiamartLead(raw({ SENDER_EMAIL }))?.email).toBeNull();
  });
  it('never makes up a time: another format or the future is empty', () => {
    for (const QUERY_TIME of ['01-Dec-2026 15:50:00', '', null, '2026-13-41 10:00:00', '2026-12-01 18:00:00'])
      expect(parseIndiamartLead(raw({ QUERY_TIME }))?.queryTime).toBeNull();
  });
  it('cuts long text and removes control characters', () => {
    const lead = parseIndiamartLead(raw({ QUERY_MESSAGE: `a\u0000b${'x'.repeat(5000)}`, SENDER_NAME: 'n'.repeat(300), QUERY_PRODUCT_NAME: 'one\ntwo' }))!;
    expect(lead.message).toHaveLength(4000);
    expect(lead.message!.startsWith('abx')).toBe(true);
    expect(lead.name).toHaveLength(200);
    expect(lead.product).toBe('one two');
  });
});

describe('fetchIndiamartLeads', () => {
  const range = [new Date('2026-12-01T11:00:00Z'), new Date('2026-12-01T12:00:00Z')] as const;
  it('asks the one host without following redirects elsewhere, and never cuts off an answer: too much is its own kind', async () => {
    const rows = Array.from({ length: 5001 }, (_, i) => ({ UNIQUE_QUERY_ID: String(i + 1) }));
    const body = (count: number) => ({ ok: true, status: 200, body: JSON.stringify({ CODE: 200, RESPONSE: rows.slice(0, count) }) });
    h.safeFetch.mockResolvedValueOnce(body(5001)).mockResolvedValueOnce({ ok: false, error: 'too_large' });
    expect(await fetchIndiamartLeads(KEY, ...range)).toEqual({ kind: 'too_large' });
    expect(await fetchIndiamartLeads(KEY, ...range)).toEqual({ kind: 'too_large' });
    h.safeFetch.mockClear();
    h.safeFetch.mockResolvedValue(body(5000));
    const answer = await fetchIndiamartLeads(KEY, ...range);
    expect(answer.kind === 'leads' && answer.leads.length).toBe(5000);
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
    expect(new URL(h.safeFetch.mock.calls[0][0]).hostname).toBe('mapi.indiamart.com');
  });
  it('answers retry for a network problem, and logs and returns neither the key nor the address', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    for (const error of ['timeout', 'blocked']) {
      h.safeFetch.mockResolvedValueOnce({ ok: false, error });
      expect(await fetchIndiamartLeads(KEY, ...range)).toEqual({ kind: 'retry' });
    }
    h.safeFetch.mockRejectedValueOnce(new Error(`failed ${KEY}`));
    expect(await fetchIndiamartLeads(KEY, ...range)).toEqual({ kind: 'retry' });
    h.safeFetch.mockResolvedValueOnce({ ok: true, status: 200, body: JSON.stringify({ CODE: 401, MESSAGE: `bad key ${KEY}` }) });
    expect(await fetchIndiamartLeads(KEY, ...range)).toEqual({ kind: 'key_invalid' });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

it('backs off longer after each refusal', () => {
  const minutes = (kind: Parameters<typeof nextPullDelayMs>[0], counts: number[]) => counts.map((n) => nextPullDelayMs(kind, n) / 60_000);
  expect(minutes('throttled', [0, 1, 2, 3, 9])).toEqual([6, 12, 24, 48, 48]);
  expect(minutes('retry', [0, 1, 2, 3, 9])).toEqual([10, 20, 40, 60, 60]);
  expect(minutes('blocked', [0, 5])).toEqual([20, 20]);
  expect(minutes('bad_request', [0, 5])).toEqual([60, 60]);
  expect(minutes('too_large', [0, 5])).toEqual([6, 6]);
  expect(minutes('leads', [4])).toEqual([10]);
  expect(minutes('empty', [0])).toEqual([10]);
});
