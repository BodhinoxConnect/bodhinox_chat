// spam-a: what Meta's answers to a block or unblock mean, and the request itself.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setWhatsAppUserBlock, type UserBlockResult } from './meta-api';
import { classifyBlockResult } from './user-block';

const result = (over: Partial<UserBlockResult>): UserBlockResult => ({ httpStatus: 200, applied: false, userErrorCode: null, errorCode: null, ...over });

describe('classifyBlockResult', () => {
  it('is done only when Meta lists the customer', () => {
    expect(classifyBlockResult(result({ applied: true }))).toEqual({ state: 'done', code: null });
  });
  it.each([[131047, 'window_closed'], [131021, 'self'], [139101, 'limit_reached'], [130429, 'rate_limited'], [100, 'not_allowed'], [190, 'not_allowed'], [139100, 'meta_error']])(
    'names %i %s', (userErrorCode, code) => {
      expect(classifyBlockResult(result({ httpStatus: 400, userErrorCode }))).toEqual({ state: 'failed', code });
    });
  it('never guesses: no answer, a 5xx, 139103, 139102 and a 200 without the customer are unknown', () => {
    for (const value of [null, result({ httpStatus: 503 }), result({ httpStatus: 400, userErrorCode: 139103 }), result({ httpStatus: 400, errorCode: 139102 }), result({})])
      expect(classifyBlockResult(value)).toEqual({ state: 'unknown', code: null });
  });
});

describe('setWhatsAppUserBlock', () => {
  afterEach(() => vi.unstubAllGlobals());
  const args = { phoneNumberId: '123', accessToken: 'token', user: '+919876543210' };
  const meta = (body: unknown, status = 200) => {
    const fetch = vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
    vi.stubGlobal('fetch', fetch);
    return fetch as unknown as ReturnType<typeof vi.fn>;
  };
  it.each([[true, 'POST', 'added_users'], [false, 'DELETE', 'removed_users']])('block %s is a %s', async (block, method, list) => {
    const fetch = meta({ messaging_product: 'whatsapp', block_users: { [list]: [{ input: '+919876543210', wa_id: '919876543210' }] } });
    expect(await setWhatsAppUserBlock({ ...args, block })).toEqual({ httpStatus: 200, applied: true, userErrorCode: null, errorCode: null });
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toMatch(/\/123\/block_users$/);
    expect(init.method).toBe(method);
    expect(JSON.parse(init.body)).toEqual({ messaging_product: 'whatsapp', block_users: [{ user: '+919876543210' }] });
  });
  it('returns the customer’s own code on a 400 instead of throwing', async () => {
    meta({ error: { code: 139100 }, block_users: { failed_users: [{ input: '+919876543210', errors: [{ code: 131047 }] }] } }, 400);
    expect(await setWhatsAppUserBlock({ ...args, block: true })).toEqual({ httpStatus: 400, applied: false, userErrorCode: 131047, errorCode: 139100 });
  });
  it('throws on an answer that is not JSON', async () => {
    meta('<html>', 502);
    await expect(setWhatsAppUserBlock({ ...args, block: true })).rejects.toThrow();
  });
});
