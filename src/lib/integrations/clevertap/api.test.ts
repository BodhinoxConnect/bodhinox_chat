import { describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', () => ({ safeFetch: h.safeFetch, SAFE_FETCH_MAX_BYTES: 1_000_000 }));

import { classifyClevertapAnswer, clevertapTest, clevertapUpload, parseClevertapAuth } from './api';
import { CLEVERTAP_HOSTS, CLEVERTAP_REGIONS, clevertapEnabled } from './config';
import { eventRecord, profileRecord, type ContactRow } from './push';
import { readClevertapCall } from './receive';

// Backlog 276: answers as on CleverTap's public pages (docs/integrations/clevertap.md); CleverTap itself is never called.
const AUTH = { region: 'in1', projectId: 'W9R-486-4W5Z', passcode: 'AAE-BOD-CXUL' } as const;
const ID = '11111111-1111-4111-8111-111111111111';
const contact = (over: Partial<ContactRow> = {}): ContactRow =>
  ({ id: ID, name: ' Asha ', phone: '919812345678', email: 'a@example.test', city: 'Pune', opted_in_at: new Date(), opted_out_at: null, tags: ['VIP', 'New'], ...over });

describe('CleverTap client (backlog 276)', () => {
  it('is on only for exactly "true"', () => {
    for (const v of [undefined, '', 'TRUE', '1', 'true ']) expect(clevertapEnabled({ CLEVERTAP_ENABLED: v })).toBe(false);
    expect(clevertapEnabled({ CLEVERTAP_ENABLED: 'true' })).toBe(true);
  });

  it('takes a region from the fixed list only, and nothing that could change a header', () => {
    expect(parseClevertapAuth({ ...AUTH, passcode: ' AAE-BOD-CXUL ' })).toEqual(AUTH);
    for (const bad of [{ region: 'evil.example.com' }, { region: 'toString' }, { region: 1 }, { projectId: 'a b' }, { projectId: 'x' }, { passcode: 'ab\r\nX: 1234' }, { passcode: '' }])
      expect(parseClevertapAuth({ ...AUTH, ...bad })).toBeNull();
    expect(parseClevertapAuth(null)).toBeNull();
  });

  it('calls only the region\'s own https host', async () => {
    h.safeFetch.mockResolvedValue({ ok: true, status: 200, body: '{"status":"success","processed":1,"unprocessed":[]}' });
    for (const region of CLEVERTAP_REGIONS) {
      expect(await clevertapTest({ ...AUTH, region })).toEqual({ ok: true, refused: 0 });
      expect(h.safeFetch.mock.lastCall![0]).toBe(`https://${CLEVERTAP_HOSTS[region]}/1/upload?dryRun=1`);
    }
  });

  it('tells a refusal before the work from a lost answer', async () => {
    const of = (status: number, body: unknown = {}) => classifyClevertapAnswer({ status, body: JSON.stringify(body) });
    expect(of(200, { status: 'success', processed: 2, unprocessed: [] })).toEqual({ ok: true, refused: 0 });
    expect(of(200, { status: 'partial', processed: 1, unprocessed: [{ status: 'fail', code: 516 }] })).toEqual({ ok: true, refused: 1 });
    expect(of(200, { status: 'fail', processed: 0, unprocessed: [{ code: 523 }] })).toEqual({ ok: true, refused: 1 });
    expect(of(200, { status: 'fail', error: 'x', code: 1 })).toEqual({ ok: false, status: 'refused' });
    expect(of(401)).toEqual({ ok: false, status: 'key_invalid' });
    for (const busy of [429, 503]) expect(of(busy)).toEqual({ ok: false, status: 'busy' });
    expect(of(400)).toEqual({ ok: false, status: 'refused' });
    for (const lost of [500, 502]) expect(of(lost)).toEqual({ ok: false, status: 'unclear' });
    expect(classifyClevertapAnswer({ status: 200, body: '<html>' })).toEqual({ ok: false, status: 'unclear' });
    h.safeFetch.mockResolvedValue({ ok: false, error: 'timeout' });
    expect(await clevertapUpload(AUTH, [])).toEqual({ ok: false, status: 'unclear' });
    h.safeFetch.mockResolvedValue({ ok: false, error: 'blocked' });
    expect(await clevertapUpload(AUTH, [])).toEqual({ ok: false, status: 'refused' });
  });

  it('sends the chosen fields only, always an opt-out, and never an opt-in that would switch messages on', () => {
    expect(profileRecord(contact(), ['name', 'phone', 'email', 'city', 'tags', 'opt_in'])).toEqual({ identity: ID, type: 'profile', profileData: {
      'Bodhinox Contact': 'yes', Name: 'Asha', Phone: '+919812345678', Email: 'a@example.test', 'Bodhinox City': 'Pune', 'Bodhinox Tags': 'VIP, New', 'Bodhinox Opt In': 'opted_in' } });
    expect(profileRecord(contact({ opted_out_at: new Date() }), [])).toEqual({ identity: ID, type: 'profile', profileData: { 'Bodhinox Contact': 'yes', 'MSG-whatsapp': false } });
    // A value CleverTap would refuse the whole record for is left out.
    expect(profileRecord(contact({ phone: '17841400000000001', email: 'nope', name: null, tags: null }), ['name', 'phone', 'email', 'tags']).profileData)
      .toEqual({ 'Bodhinox Contact': 'yes', 'Bodhinox Tags': 'none' });
  });

  it('puts only known ids, states and the amount into an event', () => {
    expect(eventRecord({ event: 'order.paid', contact_id: ID, channel: null, occurred_at: new Date(1_700_000_000_500),
      data: { order_id: 'o1', total_minor: 12_550, currency: 'INR', note: 'call me', customer_name: 'Asha' } })).toEqual({
      identity: ID, type: 'event', evtName: 'Bodhinox Order Paid', ts: 1_700_000_000, evtData: { 'Order ID': 'o1', Currency: 'INR', Amount: 125.5 } });
  });

  it('reads both documented shapes of a webhook call', () => {
    const small = readClevertapCall({ targetId: 1, key_values: { bodhinox_tag: 'VIP', bodhinox_flow: 'Hello' }, profiles: [
      { identity: 'app-7', all_identities: ['app-7', ID.toUpperCase()], phone: '+919812345678', name: 'Asha', email: 'a@example.test', systemProfileData: { whatsappSubscription: false },
        key_values: { bodhinox_tag: 'Own' } }] })!;
    expect(small).toMatchObject({ test: false, people: [{ person: { contactId: ID, phone: '+919812345678', name: 'Asha', email: 'a@example.test', optOut: true, tag: 'Own', flow: 'Hello' } }] });
    const capital = readClevertapCall({ targetId: 1, profiles: { Identity: ID, Email: 'bad' } })!;
    expect(capital.people[0].person).toMatchObject({ contactId: ID, email: null, optOut: false, tag: null, flow: null });
    expect(readClevertapCall({ is_test: true, profiles: [] })).toEqual({ test: true, people: [] });
    for (const bad of [null, [], {}, { profiles: 'x' }, { profiles: Array.from({ length: 1_001 }, () => ({})) }]) expect(readClevertapCall(bad)).toBeNull();
    // One person twice in a call is one; another campaign is another.
    const twice = { targetId: 1, profiles: [{ identity: 'a' }, { identity: 'a' }] };
    expect(readClevertapCall(twice)!.people).toHaveLength(1);
    expect(readClevertapCall({ ...twice, targetId: 2 })!.people[0].key).not.toBe(readClevertapCall(twice)!.people[0].key);
  });
});
