// v2.4-g: the Mailchimp client. The strict key and host checks (no SSRF), the member id, the double opt-in body, and what each answer means.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

import {
  classifyMailchimpAnswer, mailchimpAccount, mailchimpBase, mailchimpHostAllowed, mailchimpListHasFname, mailchimpLists, mailchimpAddMember,
  parseMailchimpKey, addMemberBody,
} from './mailchimp';

const HEX = '0123456789abcdef0123456789abcdef';
const AUTH = { key: `${HEX}-us21`, dc: 'us21' };
const reply = (status: number, body: unknown) => ({ ok: true, status, body: typeof body === 'string' ? body : JSON.stringify(body) });

beforeEach(() => { h.safeFetch.mockReset(); });

describe('parseMailchimpKey', () => {
  it('accepts a key with its data centre', () => {
    expect(parseMailchimpKey(`${HEX}-us21`)).toEqual({ key: `${HEX}-us21`, dc: 'us21' });
    expect(parseMailchimpKey(` ${HEX}-us1 `)).toEqual({ key: `${HEX}-us1`, dc: 'us1' });
  });

  it.each([
    HEX, `${HEX}-`, `${HEX}-us`, `${HEX}-us21.evil.com`, `${HEX}-us21/x`, `${HEX}-localhost`, `${HEX.toUpperCase()}-us21`, `${HEX}-US21`,
    `${HEX}-us21:443`, `${HEX}-us1234`, `${HEX}-eu1`, `${HEX}-us21@evil.com`, `${HEX}0-us21`, '', 42, null,
  ])('refuses %s', (raw) => {
    expect(parseMailchimpKey(raw)).toBeNull();
  });
});

describe('hosts', () => {
  it('allows only a Mailchimp data centre API host', () => {
    expect(mailchimpHostAllowed('us21.api.mailchimp.com')).toBe(true);
    for (const host of ['api.mailchimp.com', 'us21.api.mailchimp.com.evil.com', 'evil.com', 'localhost', '127.0.0.1', 'us21.api.mailchimp.co',
      'x.us21.api.mailchimp.com', 'us21-api.mailchimp.com', 'login.mailchimp.com']) expect(mailchimpHostAllowed(host), host).toBe(false);
  });

  it('builds the base only from a checked data centre', () => {
    expect(mailchimpBase('us21')).toBe('https://us21.api.mailchimp.com/3.0');
    expect(() => mailchimpBase('evil.com/')).toThrow();
    expect(() => mailchimpBase('127.0.0.1')).toThrow();
  });
});

describe('member', () => {
  it('is always a new pending (double opt-in) member, with FNAME only when the audience has it', () => {
    expect(addMemberBody('a@b.co', 'Asha', true)).toEqual({ email_address: 'a@b.co', status: 'pending', merge_fields: { FNAME: 'Asha' } });
    expect(addMemberBody('a@b.co', 'Asha', false)).toEqual({ email_address: 'a@b.co', status: 'pending' });
    expect(addMemberBody('a@b.co', null, true)).toEqual({ email_address: 'a@b.co', status: 'pending' });
    // FNAME is the first name only: the first word of the contact's full name.
    expect(addMemberBody('a@b.co', '  Asha   Rao Kumar ', true)).toEqual({ email_address: 'a@b.co', status: 'pending', merge_fields: { FNAME: 'Asha' } });
    expect(addMemberBody('a@b.co', '   ', true)).toEqual({ email_address: 'a@b.co', status: 'pending' });
    expect(JSON.stringify(addMemberBody('a@b.co', 'Asha', true))).not.toMatch(/"status"\s*:\s*"subscribed"/);
  });

  it('sends one create-only POST to the data centre host with basic auth, skip_merge_validation and the pending body', async () => {
    h.safeFetch.mockResolvedValue(reply(200, { id: 'x', status: 'pending' }));
    expect(await mailchimpAddMember(AUTH, 'abc123', { email: 'asha@example.com', name: 'Asha', listHasFname: true })).toEqual({ ok: true, value: true });
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
    const [url, init] = h.safeFetch.mock.calls[0] as [string, { method: string; headers: Record<string, string>; body: string }];
    expect(url).toBe('https://us21.api.mailchimp.com/3.0/lists/abc123/members?skip_merge_validation=true');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from(`bodhinox:${HEX}-us21`).toString('base64')}`);
    expect(JSON.parse(init.body)).toEqual({ email_address: 'asha@example.com', status: 'pending', merge_fields: { FNAME: 'Asha' } });
  });

  it("never updates an existing member: 'Member Exists' is done after one call, with no PUT or PATCH", async () => {
    h.safeFetch.mockResolvedValue(reply(400, { title: 'Member Exists', detail: 'asha@example.com is already a list member.' }));
    expect(await mailchimpAddMember(AUTH, 'abc123', { email: 'asha@example.com', name: 'Someone Else', listHasFname: true })).toEqual({ ok: true, value: true });
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
    expect(h.safeFetch.mock.calls.every(([, init]) => (init as { method: string }).method === 'POST')).toBe(true);
  });

  it('never calls with a list id that is not plain', async () => {
    expect(await mailchimpAddMember(AUTH, '../evil', { email: 'a@b.co', name: null, listHasFname: false })).toEqual({ ok: false, status: 'list_missing' });
    expect(h.safeFetch).not.toHaveBeenCalled();
  });
});

describe('answers', () => {
  it.each([
    [200, {}, 'ok'],
    [400, { title: 'Member In Compliance State' }, 'refused'],
    [400, { title: 'Forgotten Email Not Subscribed' }, 'refused'],
    [400, { title: 'Invalid Resource' }, 'refused'],
    [400, { title: 'Invalid Resource', detail: 'Your merge fields were invalid.', errors: [{ field: 'LNAME', message: 'Please enter a value' }] }, 'refused'],
    [400, { title: 'Member Exists' }, 'exists'],
    [400, { title: 'Something Else' }, 'unexpected'],
    [400, 'not json', 'unexpected'],
    [401, {}, 'key_invalid'],
    [403, {}, 'key_invalid'],
    [404, {}, 'list_missing'],
    [429, {}, 'retry'],
    [500, {}, 'retry'],
    [503, {}, 'retry'],
    [302, {}, 'unexpected'],
  ])('%s %j is %s', (status, body, meaning) => {
    expect(classifyMailchimpAnswer({ status, body: typeof body === 'string' ? body : JSON.stringify(body) })).toBe(meaning);
  });

  it('treats a network failure as retry and a blocked address as unexpected', async () => {
    h.safeFetch.mockResolvedValueOnce({ ok: false, error: 'timeout' });
    expect(await mailchimpLists(AUTH)).toEqual({ ok: false, status: 'retry' });
    h.safeFetch.mockResolvedValueOnce({ ok: false, error: 'blocked' });
    expect(await mailchimpLists(AUTH)).toEqual({ ok: false, status: 'unexpected' });
  });

  it('checks the shape of every answer and never guesses', async () => {
    h.safeFetch.mockResolvedValueOnce(reply(200, { account_id: 'abc123', account_name: 'Shop' }));
    expect(await mailchimpAccount(AUTH)).toEqual({ ok: true, value: { accountId: 'abc123', label: 'Shop' } });
    h.safeFetch.mockResolvedValueOnce(reply(200, { account_name: 'Shop' }));
    expect(await mailchimpAccount(AUTH)).toEqual({ ok: false, status: 'unexpected' });
    h.safeFetch.mockResolvedValueOnce(reply(200, { lists: [{ id: 'abc123', name: 'Leads' }] }));
    expect(await mailchimpLists(AUTH)).toEqual({ ok: true, value: [{ id: 'abc123', name: 'Leads' }] });
    h.safeFetch.mockResolvedValueOnce(reply(200, { lists: [{ id: 'a/b', name: 'Leads' }] }));
    expect(await mailchimpLists(AUTH)).toEqual({ ok: false, status: 'unexpected' });
    h.safeFetch.mockResolvedValueOnce(reply(200, { lists: 'nope' }));
    expect(await mailchimpLists(AUTH)).toEqual({ ok: false, status: 'unexpected' });
    h.safeFetch.mockResolvedValueOnce(reply(200, { merge_fields: [{ tag: 'LNAME' }, { tag: 'FNAME' }] }));
    expect(await mailchimpListHasFname(AUTH, 'abc123')).toEqual({ ok: true, value: true });
    h.safeFetch.mockResolvedValueOnce(reply(200, { merge_fields: [{ tag: 'LNAME' }] }));
    expect(await mailchimpListHasFname(AUTH, 'abc123')).toEqual({ ok: true, value: false });
  });

  it('never puts the key in an error', async () => {
    h.safeFetch.mockRejectedValueOnce(new Error('boom'));
    const result = await mailchimpLists(AUTH).catch((e: unknown) => e);
    expect(JSON.stringify(result)).not.toContain(HEX);
    expect(String(result)).not.toContain(HEX);
    expect(() => mailchimpBase(`${HEX}`)).toThrow(expect.objectContaining({ message: expect.not.stringContaining(HEX) }));
  });
});
