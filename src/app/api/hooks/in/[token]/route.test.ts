import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ resolve: vi.fn(), receive: vi.fn(), limit: vi.fn(), localLimit: vi.fn() }));
vi.mock('@/lib/integrations/incoming-hooks/receive', () => ({ resolveHookByToken: h.resolve, receiveHookPost: h.receive }));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit, checkLocalRateLimit: h.localLimit,
}));

import { POST } from './route';

const TOKEN = `bhk_${'a'.repeat(43)}`;
const ok = { success: true, limit: 1, remaining: 1, reset: Date.now() + 60_000 };
const over = { ...ok, success: false, remaining: 0 };
const post = (body: BodyInit | null = '{"phone":"+919876543210"}', headers: Record<string, string> = {}, token = TOKEN) =>
  POST(new Request(`https://crm.test/api/hooks/in/${token}`,
    { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers }, duplex: 'half' } as RequestInit),
  { params: Promise.resolve({ token }) });

beforeEach(() => {
  vi.stubEnv('INCOMING_HOOKS_ENABLED', 'true');
  h.resolve.mockResolvedValue({ hookId: 'hook', accountId: 'account', hourlyCap: 500 });
  h.receive.mockResolvedValue({ kind: 'accepted', id: 'receipt' });
  h.limit.mockResolvedValue(ok);
  h.localLimit.mockReturnValue(ok);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe('POST /api/hooks/in/[token]', () => {
  it('answers 404 without a limiter or database call while the switch is off', async () => {
    vi.stubEnv('INCOMING_HOOKS_ENABLED', '');
    expect((await post()).status).toBe(404);
    for (const mock of [h.resolve, h.receive, h.limit, h.localLimit]) expect(mock).not.toHaveBeenCalled();
  });

  it('answers the same 404 for a malformed, an unknown and a just disabled link', async () => {
    const malformed = await post(undefined, {}, 'nope');
    expect(h.localLimit).not.toHaveBeenCalled();
    h.resolve.mockResolvedValueOnce(null);
    const unknown = await post();
    h.receive.mockResolvedValueOnce({ kind: 'gone' });
    const disabled = await post();
    expect([malformed.status, unknown.status, disabled.status]).toEqual([404, 404, 404]);
    const bodies = await Promise.all([malformed.text(), unknown.text(), disabled.text()]);
    expect(new Set(bodies).size).toBe(1);
  });

  it('refuses a body over 64 KB, with or without a content length', async () => {
    expect((await post('{}', { 'content-length': '70000' })).status).toBe(413);
    const stream = new ReadableStream({ start(c) { for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(20_000)); c.close(); } });
    expect((await post(stream)).status).toBe(413);
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.receive).not.toHaveBeenCalled();
  });

  it('refuses other content types, bodies that are not an object and a bad Idempotency-Key', async () => {
    expect((await post('x', { 'content-type': 'text/plain' })).status).toBe(415);
    for (const body of ['[1]', '"x"', 'null', '{', '']) expect((await post(body)).status).toBe(400);
    expect((await post('{}', { 'idempotency-key': 'x'.repeat(300) })).status).toBe(400);
    expect(h.receive).not.toHaveBeenCalled();
  });

  it("limits by address, by minute and by the link's hourly cap", async () => {
    h.localLimit.mockReturnValueOnce(over);
    const byAddress = await post();
    h.limit.mockResolvedValueOnce(over);
    const byMinute = await post();
    h.limit.mockResolvedValueOnce(ok).mockResolvedValueOnce(over);
    const byHour = await post();
    for (const res of [byAddress, byMinute, byHour]) {
      expect(res.status).toBe(429);
      expect(res.headers.get('Retry-After')).toBeTruthy();
    }
    expect(h.limit).toHaveBeenLastCalledWith('hookHour:hook', { limit: 500, windowMs: 3_600_000 });
    expect(h.receive).not.toHaveBeenCalled();
  });

  it('accepts JSON and form posts, and says when one is a duplicate or has no phone', async () => {
    const accepted = await post(undefined, { 'idempotency-key': 'lead-1' });
    expect([accepted.status, await accepted.json()]).toEqual([202, { received: true, id: 'receipt' }]);
    expect(h.receive).toHaveBeenLastCalledWith({ hookId: 'hook', accountId: 'account', body: { phone: '+919876543210' }, idempotencyKey: 'lead-1' });

    await post('phone=%2B919876543210&phone=second&__proto__=x', { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' });
    const form = h.receive.mock.lastCall![0].body;
    expect(form.phone).toBe('+919876543210');
    expect(Object.getPrototypeOf(form)).toBeNull();

    h.receive.mockResolvedValueOnce({ kind: 'duplicate' });
    const duplicate = await post();
    expect([duplicate.status, await duplicate.json()]).toEqual([202, { received: true, duplicate: true }]);
    h.receive.mockResolvedValueOnce({ kind: 'no_phone' });
    expect((await post()).status).toBe(422);
  });

  it('answers 503 on a failure and logs neither the token nor the data', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.receive.mockRejectedValueOnce(new Error(`insert failed for ${TOKEN} +919876543210`));
    expect((await post()).status).toBe(503);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/bhk_|9876543210/);
  });
});
