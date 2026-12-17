import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  beat: vi.fn(),
  rate: vi.fn(() => ({ success: true })),
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: (error: { status?: number }) => Response.json({ error: 'Denied' }, { status: error.status ?? 500 }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.rate,
  rateLimitResponse: () => Response.json({ error: 'Slow down' }, { status: 429 }),
}));
vi.mock('@/lib/inbox/conversation-presence', () => ({ beatConversationPresence: mocks.beat }));

import { LabelError } from '@/lib/inbox/labels';
import { POST } from './route';

const ID = '7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
const session = (role: string) => ({ accountId: 'tenant-a', userId: 'user-a', role, db: {}, account: { id: 'tenant-a', name: 'A' } });
const post = (body: unknown) =>
  new Request('http://local.test/api/presence/conversation', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('INBOX_COLLISION_ENABLED', 'true');
  mocks.requireRole.mockResolvedValue(session('agent'));
  mocks.rate.mockReturnValue({ success: true });
  mocks.beat.mockResolvedValue({ others: [{ name: 'Priya', typing: true }], busy: [ID] });
});
afterEach(() => vi.unstubAllEnvs());

it('answers 404 while the switch is off, before reading the session or doing anything else', async () => {
  for (const value of ['', 'TRUE', '1']) {
    vi.stubEnv('INBOX_COLLISION_ENABLED', value);
    const response = await POST(post({ conversation_id: ID, state: 'viewing' }));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
  }
  expect(mocks.requireRole).not.toHaveBeenCalled();
  expect(mocks.rate).not.toHaveBeenCalled();
  expect(mocks.beat).not.toHaveBeenCalled();
});

it('beats for the session member and answers names and busy chats, privately', async () => {
  const response = await POST(post({ conversation_id: ID, state: 'viewing', user_id: 'user-b', account_id: 'tenant-b' }));
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(await response.json()).toEqual({ others: [{ name: 'Priya', typing: true }], busy: [ID] });
  expect(mocks.requireRole).toHaveBeenCalledWith('viewer');
  expect(mocks.beat).toHaveBeenCalledWith({ accountId: 'tenant-a', userId: 'user-a', role: 'agent' }, { conversationId: ID, state: 'viewing' });
});

it('rate-limits per member', async () => {
  await POST(post({ conversation_id: ID, state: 'viewing' }));
  expect(mocks.rate).toHaveBeenCalledWith('presence:conversation:user-a', { limit: 60, windowMs: 60_000 });
  mocks.rate.mockReturnValue({ success: false });
  const response = await POST(post({ conversation_id: ID, state: 'viewing' }));
  expect(response.status).toBe(429);
  expect(mocks.beat).toHaveBeenCalledTimes(1);
});

it.each([['not json'], [{}], [{ conversation_id: ID, state: 'dancing' }], [{ conversation_id: 7, state: 'viewing' }]])(
  'refuses a bad body %j with 400 without touching the database',
  async (body) => {
    const response = await POST(post(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid' });
    expect(mocks.beat).not.toHaveBeenCalled();
  }
);

it('lets a viewer beat but not type', async () => {
  mocks.requireRole.mockResolvedValue(session('viewer'));
  const typing = await POST(post({ conversation_id: ID, state: 'typing' }));
  expect(typing.status).toBe(403);
  expect(await typing.json()).toEqual({ error: 'forbidden' });
  expect(mocks.beat).not.toHaveBeenCalled();
  const viewing = await POST(post({ conversation_id: ID, state: 'viewing' }));
  expect(viewing.status).toBe(200);
});

it('answers a hidden or unknown chat with 404', async () => {
  mocks.beat.mockRejectedValue(new LabelError('not_found', 404));
  const response = await POST(post({ conversation_id: ID, state: 'viewing' }));
  expect(response.status).toBe(404);
  expect((await response.json()).error).toBe('not_found');
});

it('passes a session failure through', async () => {
  mocks.requireRole.mockRejectedValue(Object.assign(new Error('no'), { status: 401 }));
  const response = await POST(post({ conversation_id: ID, state: 'viewing' }));
  expect(response.status).toBe(401);
  expect(mocks.beat).not.toHaveBeenCalled();
});
