// v2.0-c call permission rules, without a database: the status to act on, refusal order and reply parsing.
import { describe, expect, it } from 'vitest';

import { callRefusal, effectiveStatus, parsePermissionFilter, parsePermissionReply, requestRefusal, type PermissionFacts } from './permissions';

const now = new Date('2027-02-10T10:00:00Z');
const facts = (over: Partial<PermissionFacts> = {}): PermissionFacts => ({
  conversation: true, callingOn: true, blocked: false, optedOut: false, hasAddress: true, status: 'none', requests24h: 0, requests7d: 0,
  windowOpen: true, hasTemplate: false, ...over,
});

describe('effectiveStatus', () => {
  it('expires a temporary grant, never a permanent one', () => {
    const past = new Date(now.getTime() - 1);
    expect(effectiveStatus(null, now)).toBe('none');
    expect(effectiveStatus({ status: 'granted', is_permanent: false, expires_at: past }, now)).toBe('expired');
    expect(effectiveStatus({ status: 'granted', is_permanent: false, expires_at: new Date(now.getTime() + 1) }, now)).toBe('granted');
    expect(effectiveStatus({ status: 'granted', is_permanent: true, expires_at: null }, now)).toBe('granted');
    expect(effectiveStatus({ status: 'declined', is_permanent: false, expires_at: null }, now)).toBe('declined');
  });
});

describe('refusals', () => {
  it('reports the first problem in order', () => {
    const order: [Partial<PermissionFacts>, string][] = [
      [{ conversation: false }, 'conversation_not_found'], [{ callingOn: false }, 'calling_off'], [{ blocked: true }, 'contact_blocked'],
      [{ optedOut: true }, 'contact_opted_out'], [{ hasAddress: false }, 'no_address'], [{ status: 'granted' }, 'already_granted'],
      [{ requests24h: 1 }, 'limit_24h'], [{ requests7d: 2 }, 'limit_7d'], [{ windowOpen: false }, 'window_closed'],
    ];
    for (let i = 0; i < order.length; i++) {
      expect(requestRefusal(facts(Object.assign({}, ...order.slice(i).map(([over]) => over))), 2_000)).toBe(order[i][1]);
    }
    expect(requestRefusal(facts(), 1025)).toBe('invalid_message');
    expect(requestRefusal(facts(), 1024)).toBeNull();
    expect(requestRefusal(facts({ windowOpen: false, hasTemplate: true }))).toBeNull();
    for (const status of ['declined', 'expired', 'pending'] as const) expect(requestRefusal(facts({ status }))).toBeNull();
  });

  it('a call needs a grant that is still valid', () => {
    expect(callRefusal(facts({ status: 'granted', windowOpen: false, requests24h: 1 }))).toBeNull();
    for (const status of ['none', 'pending', 'declined', 'expired'] as const) expect(callRefusal(facts({ status }))).toBe('no_permission');
    expect(callRefusal(facts({ status: 'granted', blocked: true }))).toBe('contact_blocked');
    expect(callRefusal(facts({ status: 'granted', optedOut: true }))).toBe('contact_opted_out');
  });
});

describe('parsePermissionReply', () => {
  const message = (reply: unknown, over: Record<string, unknown> = {}) => ({ id: 'wamid.R', timestamp: '1801000000', interactive: { call_permission_reply: reply }, ...over });
  const at = new Date(1801000000 * 1000);

  it('reads temporary, permanent, declined and automatic replies', () => {
    expect(parsePermissionReply(message({ response: 'accept', is_permanent: false, expiration_timestamp: 1801100000, response_source: 'user_action' })))
      .toEqual({ wamid: 'wamid.R', granted: true, permanent: false, at, expiresAt: new Date(1801100000 * 1000), source: 'user_action' });
    expect(parsePermissionReply(message({ response: 'accept' }))?.expiresAt).toEqual(new Date(at.getTime() + 7 * 86_400_000));
    expect(parsePermissionReply(message({ response: 'accept', is_permanent: true, expiration_timestamp: 1801100000 })))
      .toMatchObject({ permanent: true, expiresAt: null });
    expect(parsePermissionReply(message({ response: 'reject', is_permanent: true, response_source: 'automatic' })))
      .toMatchObject({ granted: false, permanent: false, expiresAt: null, source: 'automatic' });
  });

  it('is null for anything malformed', () => {
    for (const reply of [null, 'accept', {}, { response: 'maybe' }]) expect(parsePermissionReply(message(reply))).toBeNull();
    expect(parsePermissionReply(message({ response: 'accept' }, { id: '' }))).toBeNull();
    expect(parsePermissionReply(message({ response: 'accept' }, { timestamp: 'soon' }))).toBeNull();
    expect(parsePermissionReply({})).toBeNull();
  });
});

describe('parsePermissionFilter', () => {
  const parse = (query: string) => parsePermissionFilter(new URLSearchParams(query));
  it('takes the documented filters only', () => {
    expect(parse('')).toEqual({ status: null, numberId: null, limit: 30, cursor: null });
    const id = '33333333-3333-4333-8333-333333333333';
    expect(parse(`status=expired&limit=5&cursor=2027-02-10T10:00:00.123456Z|${id}`)).toEqual({
      status: 'expired', numberId: null, limit: 5, cursor: { at: '2027-02-10T10:00:00.123456Z', id },
    });
    for (const bad of ['status=none', 'number_id=x', 'limit=0', 'limit=101', 'limit=a', 'cursor=x', `cursor=2027-02-31T10:00:00.000000Z|${id}`]) {
      expect(() => parse(bad), bad).toThrow();
    }
  });
});
