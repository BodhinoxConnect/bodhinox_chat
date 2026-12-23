import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'agent', session: vi.fn(), list: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.session }));
vi.mock('@/lib/inbox/chat-export', async (original) => ({ ...(await original<typeof import('@/lib/inbox/chat-export')>()), listChatExports: h.list }));

import { ChatExportError } from '@/lib/inbox/chat-export';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET } from './route';

const get = (query = '') => GET(new Request(`http://x/api/chat-exports${query}`));
beforeEach(() => {
  __resetRateLimitForTests();
  vi.stubEnv('CHAT_EXPORT_V2_ENABLED', 'true');
  for (const name of ['SMTP_URL', 'AUTH_EMAIL_FROM', 'APP_URL', 'NEXT_PUBLIC_APP_URL']) vi.stubEnv(name, '');
  h.role = 'agent';
  h.session.mockImplementation(async () => ({ userId: 'u', accountId: 'a', role: h.role }));
  h.list.mockResolvedValue([]);
});
afterEach(() => { vi.unstubAllEnvs(); });

it('is 404 while the switch is off, before the session is read', async () => {
  vi.stubEnv('CHAT_EXPORT_V2_ENABLED', 'false');
  expect((await get()).status).toBe(404);
  expect(h.session).not.toHaveBeenCalled();
});

it('lists the exports of one chat with what the window may offer', async () => {
  const res = await get('?conversation=c1');
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(await res.json()).toEqual({ exports: [], emailAvailable: false, formats: ['csv', 'xlsx', 'txt'], syncLimit: 10_000, mediaLimitMb: 250, linkHours: 24 });
  expect(h.list.mock.calls[0][1]).toBe('c1');
  vi.stubEnv('SMTP_URL', 'smtp://x');
  vi.stubEnv('AUTH_EMAIL_FROM', 'a@example.test');
  expect((await (await get()).json()).emailAvailable).toBe(false);
  vi.stubEnv('APP_URL', 'https://app.example.test');
  expect((await (await get()).json()).emailAvailable).toBe(true);
});

it('refuses a viewer and a malformed chat id', async () => {
  h.list.mockRejectedValue(new ChatExportError('invalid_request'));
  expect((await get('?conversation=x')).status).toBe(400);
  h.role = 'viewer';
  expect((await get()).status).toBe(403);
});
