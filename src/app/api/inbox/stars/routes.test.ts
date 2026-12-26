// A01: switch, role, rate limit and input checks of the star, mute, unread-for-me and muted-list routes.
// CSRF/mutation origin is enforced for every /api mutation by src/proxy.ts (its own tests).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const ID = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({
  signedIn: true, limited: false, sessions: 0,
  setStar: vi.fn(), listStars: vi.fn(), setMemberState: vi.fn(), listMuted: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (importOriginal) => {
  const { UnauthorizedError } = await import('@/lib/auth/errors');
  return {
    ...(await importOriginal<typeof import('@/lib/auth/account')>()),
    requireRole: async (min: string) => {
      h.sessions += 1;
      if (!h.signedIn) throw new UnauthorizedError();
      // The tools are personal, so the lowest role is enough everywhere.
      expect(min).toBe('viewer');
      return { userId: USER, accountId: ACCOUNT, role: 'viewer' };
    },
  };
});
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: () => ({ success: !h.limited }),
  rateLimitResponse: () => Response.json({}, { status: 429 }),
}));
vi.mock('@/lib/inbox/stars', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/inbox/stars')>()), setStar: h.setStar, listStars: h.listStars,
}));
vi.mock('@/lib/inbox/member-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/inbox/member-state')>()), setMemberState: h.setMemberState, listMuted: h.listMuted,
}));

import { LabelError } from '@/lib/inbox/labels';
import * as mute from '../../conversations/[id]/mute/route';
import * as unread from '../../conversations/[id]/unread-for-me/route';
import * as star from '../messages/[messageId]/star/route';
import * as muted from '../muted/route';
import * as stars from './route';

const tenant = { accountId: ACCOUNT, userId: USER, role: 'viewer' };
const request = (query = '') => new Request(`http://localhost/x${query}`);
const chat = { params: Promise.resolve({ id: ID }) };
const message = { params: Promise.resolve({ messageId: ID }) };
const writes: [string, () => Promise<Response>, ReturnType<typeof vi.fn>, unknown[]][] = [
  ['star', () => star.PUT(request(), message), h.setStar, [tenant, ID, true]],
  ['unstar', () => star.DELETE(request(), message), h.setStar, [tenant, ID, false]],
  ['mute', () => mute.PUT(request(), chat), h.setMemberState, [tenant, ID, 'muted_at', true]],
  ['unmute', () => mute.DELETE(request(), chat), h.setMemberState, [tenant, ID, 'muted_at', false]],
  ['mark unread for me', () => unread.PUT(request(), chat), h.setMemberState, [tenant, ID, 'unread_marked_at', true]],
  ['clear unread for me', () => unread.DELETE(request(), chat), h.setMemberState, [tenant, ID, 'unread_marked_at', false]],
];
const reads: [string, () => Promise<Response>][] = [['stars', () => stars.GET(request())], ['muted', () => muted.GET()]];

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h, { signedIn: true, limited: false, sessions: 0 });
  vi.stubEnv('INBOX_CHAT_TOOLS_ENABLED', 'true');
  h.listStars.mockResolvedValue({ messages: [], next_cursor: null });
  h.listMuted.mockResolvedValue([ID]);
});
afterEach(() => vi.unstubAllEnvs());

describe('chat tools routes', () => {
  it.each([...writes.map(([name, call]) => [name, call] as const), ...reads])('%s: 404 before any work while the switch is off, 401 signed out', async (_name, call) => {
    for (const value of ['', '1', 'TRUE']) {
      vi.stubEnv('INBOX_CHAT_TOOLS_ENABLED', value);
      expect((await call()).status).toBe(404);
    }
    expect(h.sessions).toBe(0);
    vi.stubEnv('INBOX_CHAT_TOOLS_ENABLED', 'true');
    h.signedIn = false;
    expect((await call()).status).toBe(401);
    for (const mock of [h.setStar, h.listStars, h.setMemberState, h.listMuted]) expect(mock).not.toHaveBeenCalled();
  });

  it.each(writes)('%s: any member, for the session user only; 404 passes through; rate limited', async (_name, call, mock, args) => {
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(mock).toHaveBeenLastCalledWith(...args);
    mock.mockRejectedValueOnce(new LabelError('not_found', 404));
    expect((await call()).status).toBe(404);
    h.limited = true;
    expect((await call()).status).toBe(429);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('lists stars with a checked chat, limit and cursor, and the muted chats, uncached', async () => {
    const response = await stars.GET(request(`?conversation_id=${ID}&limit=100`));
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(h.listStars).toHaveBeenLastCalledWith(tenant, { conversationId: ID, cursor: undefined, limit: 100 });
    await stars.GET(request());
    expect(h.listStars).toHaveBeenLastCalledWith(tenant, { conversationId: undefined, cursor: undefined, limit: 50 });
    for (const bad of ['?conversation_id=x', '?limit=0', '?limit=101', '?limit=x', '?cursor=x'])
      expect((await stars.GET(request(bad))).status, bad).toBe(400);
    expect(h.listStars).toHaveBeenCalledTimes(2);
    expect(await (await muted.GET()).json()).toEqual({ conversation_ids: [ID] });
  });
});
