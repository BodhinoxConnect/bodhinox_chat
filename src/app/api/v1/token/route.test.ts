// v3.2-c: POST /api/v1/token.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { unauthorized } from '@/lib/api/v1/respond';

const h = vi.hoisted(() => ({ requireApiKey: vi.fn() }));
vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: h.requireApiKey }));
import { readApiToken } from '@/lib/api-keys/token';
import { POST } from './route';

const NOW = Date.parse('2027-03-23T10:00:00.400Z');
const ctx = { keyId: '11111111-1111-4111-8111-111111111111', accountId: '22222222-2222-4222-8222-222222222222',
  scopes: ['contacts:read', 'messages:send'], secretExpiresAt: null as number | null };
const post = async (body?: string) => {
  const response = await POST(new Request('http://localhost/api/v1/token', { method: 'POST', body }));
  return { status: response.status, ...(await response.json()) };
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  vi.stubEnv('API_KEY_EXPIRY_ENABLED', 'true');
  vi.stubEnv('ENCRYPTION_KEY', 'ab'.repeat(32));
  h.requireApiKey.mockReset().mockResolvedValue(ctx);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it('switch off: 404 before the key is looked at', async () => {
  vi.stubEnv('API_KEY_EXPIRY_ENABLED', '');
  expect((await post()).status).toBe(404);
  expect(h.requireApiKey).not.toHaveBeenCalled();
});

it.each([undefined, '', '{}'])('body %j: all the scopes of the key, for 15 minutes', async (body) => {
  const { status, data } = await post(body);
  expect(status).toBe(200);
  expect(data).toEqual({ token: expect.stringMatching(/^wacrm_tok_/), token_type: 'Bearer', expires_at: '2027-03-23T10:15:00.000Z', expires_in: 899, scopes: ctx.scopes });
  expect(readApiToken(data.token)).toEqual({ keyId: ctx.keyId, accountId: ctx.accountId, scopes: ctx.scopes, expiresAtMs: Date.parse(data.expires_at) });
});

it('only the scopes asked for, and never one the key lacks', async () => {
  const { data } = await post('{"scopes":["contacts:read"]}');
  expect(data.scopes).toEqual(['contacts:read']);
  expect(readApiToken(data.token)?.scopes).toEqual(['contacts:read']);
  expect(await post('{"scopes":["contacts:read","contacts:write"]}')).toEqual({ status: 403,
    error: { code: 'forbidden', message: "This API key is missing the 'contacts:write' scope" } });
});

it.each(['{"scopes":["nope"]}', '{"scopes":"contacts:read"}', '{"scopes":null}', '{', '[]', 'null', `{"x":"${'y'.repeat(2048)}"}`])('400 for %.40s', async (body) => {
  expect((await post(body)).status).toBe(400);
});

it('refuses a token as the credential', async () => {
  h.requireApiKey.mockRejectedValue(unauthorized());
  expect((await post()).status).toBe(401);
  expect(h.requireApiKey).toHaveBeenCalledWith(expect.any(Request), undefined, { allowToken: false });
});

it('ends with the secret that asked for it', async () => {
  h.requireApiKey.mockResolvedValue({ ...ctx, secretExpiresAt: NOW + 60_000 });
  const { data } = await post();
  expect(data).toMatchObject({ expires_at: '2027-03-23T10:01:00.000Z', expires_in: 59 });
  expect(readApiToken(data.token)?.expiresAtMs).toBe(Date.parse(data.expires_at));
});
