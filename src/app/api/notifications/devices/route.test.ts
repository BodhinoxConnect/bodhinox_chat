// The gates in front of the phone routes. What they store is in phone-devices.integration.test.ts.
import { beforeEach, expect, it, vi } from 'vitest';
import { ForbiddenError, UnauthorizedError } from '@/lib/auth/errors';

const ID = '33333333-3333-4333-8333-333333333333';
const member = { accountId: 'tenant-a', userId: 'user-a', role: 'viewer', sessionId: 'session-a' };
const h = vi.hoisted(() => ({
  session: vi.fn(), mutation: vi.fn(), limited: false,
  list: vi.fn(async () => [{ id: 'phone' }]), register: vi.fn(async () => ({ id: 'phone' })),
  enable: vi.fn(async (): Promise<unknown> => ({ id: 'phone' })), remove: vi.fn(async () => true),
}));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.session, assertMutation: h.mutation }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async () => ({ success: !h.limited }),
  rateLimitResponse: () => Response.json({ error: 'Slow down' }, { status: 429 }),
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
}));
vi.mock('@/lib/notifications/phone-devices', async (original) => ({
  ...(await original<typeof import('@/lib/notifications/phone-devices')>()),
  listPhones: h.list, registerPhone: h.register, setPhoneEnabled: h.enable, removePhone: h.remove,
}));

import { PhoneLimitError } from '@/lib/notifications/phone-devices';
import { GET, POST } from './route';
import { DELETE, PATCH } from './[id]/route';

const phone = { platform: 'android', token: 'made-up-token', deviceName: 'Test phone', appVersion: '1.0.0' };
const req = (method: string, body?: unknown) =>
  new Request('http://x/api/notifications/devices', { method, body: body === undefined ? undefined : JSON.stringify(body) });
const at = (id = ID) => ({ params: Promise.resolve({ id }) });
const writes: [string, () => Promise<Response>][] = [
  ['POST', () => POST(req('POST', phone))],
  ['PATCH', () => PATCH(req('PATCH', { enabled: false }), at())],
  ['DELETE', () => DELETE(req('DELETE'), at())],
];
const untouched = () => { for (const call of [h.list, h.register, h.enable, h.remove]) expect(call).not.toHaveBeenCalled(); };

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv('PHONE_PUSH_ENABLED', 'true');
  h.limited = false;
  h.session.mockResolvedValue(member);
  h.mutation.mockResolvedValue(undefined);
});

it('answers the list and passes the live session on', async () => {
  const response = await GET(req('GET'));
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.json()).toEqual({ available: true, devices: [{ id: 'phone' }] });
  expect(h.list).toHaveBeenCalledWith(member);
  expect(await (await POST(req('POST', phone))).json()).toEqual({ device: { id: 'phone' } });
  expect(h.register).toHaveBeenCalledWith(member, phone);
});

it('while the switch is off, the list says so and every write answers push_disabled', async () => {
  vi.stubEnv('PHONE_PUSH_ENABLED', '');
  const list = await GET(req('GET'));
  expect([list.status, await list.json()]).toEqual([200, { available: false, devices: [] }]);
  for (const [name, write] of writes) {
    const response = await write();
    expect([response.status, await response.json()], name).toEqual([404, { error: 'push_disabled', code: 'push_disabled' }]);
  }
  untouched();
});

it.each(writes)('%s needs a session, a valid mutation and a free slot in the rate limit', async (_name, write) => {
  h.session.mockRejectedValueOnce(new UnauthorizedError());
  expect((await write()).status).toBe(401);
  h.mutation.mockRejectedValueOnce(new ForbiddenError());
  expect((await write()).status).toBe(403);
  h.limited = true;
  expect((await write()).status).toBe(429);
  untouched();
});

it('refuses a body or an id it cannot use', async () => {
  const bad = [
    await POST(req('POST', { ...phone, platform: 'web' })), await POST(req('POST')),
    await PATCH(req('PATCH', { enabled: 'yes' }), at()), await PATCH(req('PATCH'), at()),
  ];
  for (const response of bad) expect([response.status, await response.json()]).toEqual([400, { error: 'invalid_device', code: 'invalid_device' }]);
  expect((await PATCH(req('PATCH', { enabled: true }), at('not-an-id'))).status).toBe(404);
  expect((await DELETE(req('DELETE'), at('not-an-id'))).status).toBe(404);
  untouched();
});

it('says when the phone is one too many or not the member\'s', async () => {
  h.register.mockRejectedValueOnce(new PhoneLimitError());
  const full = await POST(req('POST', phone));
  expect([full.status, await full.json()]).toEqual([409, { error: 'device_limit', code: 'device_limit' }]);
  h.enable.mockResolvedValueOnce(null);
  h.remove.mockResolvedValueOnce(false);
  expect((await PATCH(req('PATCH', { enabled: true }), at())).status).toBe(404);
  expect((await DELETE(req('DELETE'), at())).status).toBe(404);
});
