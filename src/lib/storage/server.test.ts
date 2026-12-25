import { S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServerStorageFacade, deletePrivateObjects, getPrivateObjectRange, isMissingObject, privateUploadUrl, putPrivateObjectOnce } from './server';
const accountId = '11111111-1111-4111-8111-111111111111';
it('server storage rejects foreign paths and viewer writes before touching object storage', async () => {
  const storage = createServerStorageFacade({ accountId, role: 'viewer' });
  expect(
    (
      await storage
        .from('chat-media')
        .upload(`account-${accountId}/a.png`, new Uint8Array([1]), {
          contentType: 'image/png',
        })
    ).error
  ).not.toBeNull();
  expect(
    (
      await storage
        .from('chat-media')
        .remove(['account-22222222-2222-4222-8222-222222222222/a.png'])
    ).error
  ).not.toBeNull();
  expect(() =>
    storage
      .from('chat-media')
      .getPublicUrl('account-22222222-2222-4222-8222-222222222222/a.png')
  ).toThrow();
});
it('server URL compatibility returns an authenticated proxy reference', () => {
  const storage = createServerStorageFacade({ accountId, role: 'owner' });
  expect(
    storage.from('chat-media').getPublicUrl(`account-${accountId}/a.png`).data
      .publicUrl
  ).toContain('/api/media/object?bucket=chat-media&key=');
});

describe('call recording objects (v2.0-e)', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  function s3(answer: () => unknown) {
    for (const [name, value] of [['S3_BUCKET', 'b'], ['S3_ENDPOINT', 'http://127.0.0.1:1'], ['S3_REGION', 'auto'], ['S3_ACCESS_KEY_ID', 'test'], ['S3_SECRET_ACCESS_KEY', 'test']]) vi.stubEnv(name, value);
    return vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => answer() as never);
  }
  it('stores an object once: a taken key is "exists", any other failure is thrown', async () => {
    const send = s3(() => ({}));
    expect(await putPrivateObjectOnce('k', new Uint8Array([1]), 'audio/webm')).toBe('stored');
    expect((send.mock.calls[0][0] as { input: object }).input).toMatchObject({ Key: 'k', IfNoneMatch: '*' });
    send.mockImplementation(async () => { throw Object.assign(new Error('taken'), { $metadata: { httpStatusCode: 412 } }); });
    expect(await putPrivateObjectOnce('k', new Uint8Array([1]), 'audio/webm')).toBe('exists');
    send.mockImplementation(async () => { throw new Error('S3 down'); });
    await expect(putPrivateObjectOnce('k', new Uint8Array([1]), 'audio/webm')).rejects.toThrow('S3 down');
  });
  it('reads a byte range with the total size, and the whole object without one', async () => {
    const body = { transformToWebStream: () => new Response('xx').body };
    const send = s3(() => ({ Body: body, ContentLength: 2, ContentRange: 'bytes 5-6/90' }));
    expect(await getPrivateObjectRange('k', { start: 5, end: 6 })).toMatchObject({ length: 2, total: 90, contentRange: 'bytes 5-6/90' });
    expect((send.mock.calls[0][0] as { input: object }).input).toMatchObject({ Key: 'k', Range: 'bytes=5-6' });
    send.mockImplementation(async () => ({ Body: body, ContentLength: 90 }) as never);
    expect(await getPrivateObjectRange('k')).toMatchObject({ length: 90, total: 90, contentRange: undefined });
    expect((send.mock.calls[1][0] as { input: object }).input).not.toHaveProperty('Range');
  });
  it('names the files a delete left behind, or all of them when storage does not say which (ca1-a)', async () => {
    const send = s3(() => ({ Errors: [{ Key: 'b', Code: 'AccessDenied' }] }));
    await expect(deletePrivateObjects(['a', 'b'])).rejects.toMatchObject({ message: 'Object delete failed', keys: ['b'] });
    send.mockImplementation(async () => ({ Errors: [{ Code: 'InternalError' }] }) as never);
    await expect(deletePrivateObjects(['a', 'b'])).rejects.toMatchObject({ keys: ['a', 'b'] });
  });
  it('tells a missing object from storage being unreachable', () => {
    expect(isMissingObject(Object.assign(new Error('x'), { name: 'NoSuchKey' }))).toBe(true);
    expect(isMissingObject(new Error('timeout'))).toBe(false);
  });
});

describe('upload address of a private object (ca1-b)', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('signs the type, length, checksum and "only if new", so the holder can store only the declared file', async () => {
    for (const [name, value] of [['S3_BUCKET', 'b'], ['S3_ENDPOINT', 'http://127.0.0.1:1'], ['S3_REGION', 'auto'], ['S3_ACCESS_KEY_ID', 'test'], ['S3_SECRET_ACCESS_KEY', 'test']]) vi.stubEnv(name, value);
    const { url, headers } = await privateUploadUrl('w/voice-recordings/x/audio', { contentType: 'audio/ogg', bytes: 1234, sha256: 'ab'.repeat(32), expiresIn: 600 });
    const query = new URL(url).searchParams;
    expect(new URL(url).pathname.endsWith('w/voice-recordings/x/audio')).toBe(true);
    expect(query.get('X-Amz-Expires')).toBe('600');
    expect(query.get('X-Amz-SignedHeaders')!.split(';')).toEqual(['content-length', 'content-type', 'host', 'if-none-match', 'x-amz-checksum-sha256']);
    expect(headers).toEqual({ 'Content-Type': 'audio/ogg', 'Content-Length': '1234', 'If-None-Match': '*',
      'x-amz-checksum-sha256': Buffer.from('ab'.repeat(32), 'hex').toString('base64') });
    // Not the checksum of an empty body, which the client adds by itself when none is given.
    expect(url).not.toMatch(/crc32/i);
  });
});
