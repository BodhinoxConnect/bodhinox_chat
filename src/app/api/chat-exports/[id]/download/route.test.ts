import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'agent', session: vi.fn(), open: vi.fn(), file: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.session }));
vi.mock('@/lib/inbox/chat-export', async (original) => ({ ...(await original<typeof import('@/lib/inbox/chat-export')>()), openChatExportDownload: h.open }));
vi.mock('@/lib/inbox/chat-export-storage', async (original) => ({ ...(await original<typeof import('@/lib/inbox/chat-export-storage')>()), getChatExportFile: h.file }));

import { ChatExportError } from '@/lib/inbox/chat-export';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET } from './route';

const ID = '33333333-3333-4333-8333-333333333333';
const get = () => GET(new Request(`http://x/api/chat-exports/${ID}/download`), { params: Promise.resolve({ id: ID }) });
beforeEach(() => {
  __resetRateLimitForTests();
  vi.stubEnv('CHAT_EXPORT_V2_ENABLED', 'true');
  h.role = 'agent';
  h.session.mockImplementation(async () => ({ userId: 'u', accountId: 'a', role: h.role }));
  h.open.mockResolvedValue({ objectKey: 'k', fileName: 'ravi.zip', contentType: 'application/zip' });
  h.file.mockImplementation(async () => new Blob(['zip']).stream());
});
afterEach(() => { vi.unstubAllEnvs(); });

it('is 404 while the switch is off, before the session is read', async () => {
  vi.stubEnv('CHAT_EXPORT_V2_ENABLED', '');
  expect((await get()).status).toBe(404);
  expect(h.session).not.toHaveBeenCalled();
});

it('streams the file as a private attachment after the audited check', async () => {
  const res = await get();
  expect(Object.fromEntries(res.headers)).toMatchObject({
    'content-type': 'application/zip', 'content-disposition': 'attachment; filename="ravi.zip"',
    'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
  });
  expect(await res.text()).toBe('zip');
  expect(h.file).toHaveBeenCalledWith('a', 'k');
  expect(h.open.mock.invocationCallOrder[0]).toBeLessThan(h.file.mock.invocationCallOrder[0]);
});

it.each([['not_found', 404], ['not_ready', 409], ['not_available', 409]] as const)('reads no file on %s (%i)', async (code, status) => {
  h.open.mockRejectedValue(new ChatExportError(code));
  const res = await get();
  expect([res.status, await res.json()]).toEqual([status, { error: code }]);
  expect(h.file).not.toHaveBeenCalled();
});

it('says not ready when the file is gone from storage, and hides any other storage failure', async () => {
  h.file.mockRejectedValue(Object.assign(new Error('gone'), { name: 'NoSuchKey' }));
  const gone = await get();
  expect([gone.status, await gone.json()]).toEqual([409, { error: 'not_ready' }]);
  h.file.mockRejectedValue(new Error('storage down'));
  expect((await get()).status).toBe(500);
});

it('refuses a viewer', async () => {
  h.role = 'viewer';
  expect((await get()).status).toBe(403);
  expect(h.open).not.toHaveBeenCalled();
});
