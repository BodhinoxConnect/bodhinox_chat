import { beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const h = vi.hoisted(() => ({
  putMedia: vi.fn(async () => {}),
  removeMedia: vi.fn(async () => {}),
  guard: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  getMedia: vi.fn(async () => ({ object: { Body: { transformToWebStream: () => new Response('x').body } }, contentType: 'image/png' })),
  getMediaRange: vi.fn(),
  role: 'agent',
  userId: 'u-1',
  customRole: undefined as object | undefined,
}));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => ({ accountId: ACCOUNT, userId: h.userId, role: h.role, ...(h.customRole && { customRole: h.customRole }) }),
  assertMutation: async () => {},
}));
vi.mock('@/lib/storage/server', () => ({ getMedia: h.getMedia, getMediaRange: h.getMediaRange, putMedia: h.putMedia, removeMedia: h.removeMedia }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock('@/lib/inbox/media-library', async (original) => ({
  ...(await original<typeof import('@/lib/inbox/media-library')>()),
  assertDirectObjectChange: h.guard,
}));

import { MediaLibraryError } from '@/lib/inbox/media-library';
import { DELETE, GET, POST } from './route';

function upload(key: string, upsert = false, bucket = 'chat-media') {
  const form = new FormData();
  form.set('bucket', bucket);
  form.set('key', key);
  form.set('upsert', String(upsert));
  form.set('file', new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' }));
  return POST(new Request('http://localhost/api/media/object', { method: 'POST', body: form }));
}
const remove = (paths: string[], bucket = 'chat-media') =>
  DELETE(new Request('http://localhost/api/media/object', { method: 'DELETE', body: JSON.stringify({ bucket, paths }) }));

beforeEach(async () => {
  h.putMedia.mockClear();
  h.removeMedia.mockClear();
  h.guard.mockReset();
  h.getMedia.mockClear();
  h.getMediaRange.mockReset();
  h.customRole = undefined;
  h.role = 'agent';
  h.userId = 'u-1';
  // The real prefix rule, so the route test does not need a database for it.
  const real = await vi.importActual<typeof import('@/lib/inbox/media-library')>('@/lib/inbox/media-library');
  h.guard.mockImplementation(async (_tx, accountId, _bucket, key) => {
    const root = `account-${accountId}/`;
    if (String(key).startsWith(`${root}library/`) || String(key).startsWith(`${root}inbound/`))
      throw new real.MediaLibraryError('Library and inbound media can only be changed through the media library', 'forbidden', 403);
  });
});

it('refuses member uploads into the inbound media folder, which the storage limit does not count', async () => {
  const res = await upload(`account-${ACCOUNT}/inbound/a.png`);
  expect(res.status).toBe(403);
  expect(h.putMedia).not.toHaveBeenCalled();
});

it('refuses uploads and overwrites in the library folder, which belongs to /api/media/library', async () => {
  for (const upsert of [false, true]) {
    const res = await upload(`account-${ACCOUNT}/library/a.png`, upsert);
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('forbidden');
  }
  expect(h.putMedia).not.toHaveBeenCalled();
});

it('still accepts uploads elsewhere in the workspace', async () => {
  const res = await upload(`account-${ACCOUNT}/uploads/a.png`);
  expect(res.status).toBe(200);
  expect(h.putMedia).toHaveBeenCalledTimes(1);
  expect(h.guard).toHaveBeenCalledWith(expect.anything(), ACCOUNT, 'chat-media', `account-${ACCOUNT}/uploads/a.png`, { userId: 'u-1', role: 'agent' }, 'write');
});

it('refuses deleting library or inbound media and removes nothing when any path is refused', async () => {
  for (const folder of ['library', 'inbound']) {
    const res = await remove([`account-${ACCOUNT}/uploads/ok.png`, `account-${ACCOUNT}/${folder}/x.png`]);
    expect(res.status).toBe(403);
  }
  expect(h.removeMedia).not.toHaveBeenCalled();
});

it('surfaces the guard refusal for referenced or retained objects as 409', async () => {
  h.guard.mockRejectedValueOnce(new MediaLibraryError('This file is still in use', 'in_use', 409));
  const res = await remove([`account-${ACCOUNT}/uploads/used.png`]);
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: { message: 'This file is still in use', code: 'in_use' } });
  expect(h.removeMedia).not.toHaveBeenCalled();
});

it('deletes an unguarded object', async () => {
  const res = await remove([`account-${ACCOUNT}/uploads/a.png`]);
  expect(res.status).toBe(200);
  expect(h.removeMedia).toHaveBeenCalledWith(expect.objectContaining({ accountId: ACCOUNT }), 'chat-media', `account-${ACCOUNT}/uploads/a.png`);
  expect(h.guard.mock.calls[0][5]).toBe('delete');
});

it('rejects path tricks before the guard runs', async () => {
  const res = await remove([`account-${ACCOUNT}/./library/a.png`]);
  expect(res.status).toBe(400);
  expect(h.guard).not.toHaveBeenCalled();
  expect(h.removeMedia).not.toHaveBeenCalled();
});

it('refuses viewers before any lookup', async () => {
  h.role = 'viewer';
  expect((await remove([`account-${ACCOUNT}/uploads/a.png`])).status).toBe(403);
  expect(h.guard).not.toHaveBeenCalled();
  expect(h.removeMedia).not.toHaveBeenCalled();
});

it('lets a member replace their own avatar without the media library guard', async () => {
  h.userId = '22222222-2222-4222-8222-222222222222';
  const res = await upload(`${h.userId}/avatar.png`, true, 'avatars');
  expect(res.status).toBe(200);
  expect(h.guard).not.toHaveBeenCalled();
  expect(h.putMedia).toHaveBeenCalledTimes(1);
});

it('judges a custom role by the areas that use the bucket (v3.2-a)', async () => {
  const custom = (access: object) => ({ id: 'r', name: 'x', baseRole: 'admin', access, restricted: [] });
  const get = (key: string) => GET(new Request(`http://localhost/api/media/object?bucket=chat-media&key=${key}`));
  const key = `account-${ACCOUNT}/uploads/a.png`;
  h.role = 'viewer'; // The standing role of a member without chats.
  h.customRole = custom({ chats: 'none', campaigns: 'none', automation: 'none', templates: 'admin' });
  expect((await upload(key)).status).toBe(200);
  expect(h.guard).toHaveBeenLastCalledWith(expect.anything(), ACCOUNT, 'chat-media', key, { userId: 'u-1', role: 'agent' }, 'write');
  expect((await upload(key, false, 'flow-media')).status).toBe(403);
  // Files read at the chats level: a customer's own file never, others under the rules of a viewer.
  expect((await get(`account-${ACCOUNT}/inbound/a.png`)).status).not.toBe(200);
  expect(h.getMedia).not.toHaveBeenCalled();
  expect((await get(key)).status).toBe(200);
  expect(h.getMedia).toHaveBeenLastCalledWith(expect.objectContaining({ role: 'viewer' }), 'chat-media', key);
  h.customRole = custom({ chats: 'admin' });
  await get(`account-${ACCOUNT}/inbound/a.png`);
  expect(h.getMedia).toHaveBeenLastCalledWith(expect.objectContaining({ role: 'admin' }), 'chat-media', expect.any(String));
  h.customRole = custom({ chats: 'viewer', templates: 'viewer' });
  expect((await upload(key)).status).toBe(403);
  expect((await remove([key])).status).toBe(403);
});

const read = (key: string, range?: string) =>
  GET(new Request(`http://localhost/api/media/object?bucket=chat-media&key=${key}`, { headers: range ? { range } : {} }));
const SAFE = { 'content-type': 'image/png', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" };

it('serves the whole file as before without a range, or with one it does not read', async () => {
  for (const range of [undefined, 'bytes=-5', 'bytes=0-1,5-6', 'items=0-1']) {
    const response = await read(`account-${ACCOUNT}/uploads/a.png`, range);
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toEqual(SAFE);
    expect(await response.text()).toBe('x');
  }
  expect(h.getMediaRange).not.toHaveBeenCalled();
});

it('serves one range with the same safe headers, and refuses one past the end', async () => {
  const key = `account-${ACCOUNT}/uploads/a.png`;
  h.getMediaRange.mockResolvedValueOnce({ contentType: 'image/png', size: 90, part: { body: new Response('xy').body, length: 2, contentRange: 'bytes 5-6/90' } });
  const part = await read(key, 'bytes=5-6');
  expect(part.status).toBe(206);
  expect(Object.fromEntries(part.headers)).toEqual({ ...SAFE, 'accept-ranges': 'bytes', 'content-range': 'bytes 5-6/90', 'content-length': '2' });
  expect(await part.text()).toBe('xy');
  expect(h.getMediaRange).toHaveBeenCalledWith(expect.objectContaining({ accountId: ACCOUNT, role: 'agent' }), 'chat-media', key, 'bytes=5-6');
  h.getMediaRange.mockResolvedValueOnce({ contentType: 'image/png', size: 90, part: null });
  const beyond = await read(key, 'bytes=90-');
  expect([beyond.status, beyond.headers.get('content-range'), await beyond.text()]).toEqual([416, 'bytes */90', '']);
  expect(h.getMedia).not.toHaveBeenCalled();
});

it('keeps the refusals in front of a range: a file the member may not read, and a custom role without chats', async () => {
  h.getMediaRange.mockRejectedValueOnce(new Error('Media not found'));
  const refused = await read('account-22222222-2222-4222-8222-222222222222/uploads/a.png', 'bytes=0-');
  expect(refused.status).toBe(400);
  expect(await refused.json()).toEqual({ error: { message: 'Media not found' } });
  h.getMediaRange.mockClear();
  h.role = 'viewer';
  h.customRole = { id: 'r', name: 'x', baseRole: 'admin', access: { chats: 'none' }, restricted: [] };
  expect((await read(`account-${ACCOUNT}/inbound/a.png`, 'bytes=0-')).status).not.toBe(206);
  expect(h.getMediaRange).not.toHaveBeenCalled();
});
