import { afterEach, expect, it, vi } from 'vitest';

const s3 = vi.hoisted(() => ({ sent: [] as { name: string; input: Record<string, unknown> }[], fail: '' }));
vi.mock('@aws-sdk/client-s3', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-s3')>()),
  S3Client: class {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = command.constructor.name;
      s3.sent.push({ name, input: command.input });
      if (name === s3.fail) throw new Error('storage down');
      if (name === 'CreateMultipartUploadCommand') return { UploadId: 'up-1' };
      if (name === 'UploadPartCommand') return { ETag: `etag-${command.input.PartNumber}` };
      return {};
    }
  },
}));

import { assertOwnChatExportKey, chatExportObjectKey, chatExportSink } from './chat-export-storage';

const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222', E = '33333333-3333-4333-8333-33333333333A';

it('gives every export one key inside its workspace', () => {
  for (const ext of ['csv', 'xlsx', 'txt', 'zip'] as const) {
    const key = chatExportObjectKey(A, E, ext);
    expect(key).toBe(`${A}/chat-exports/${E.toLowerCase()}.${ext}`);
    expect(assertOwnChatExportKey(A, key)).toBe(ext);
  }
  expect(() => chatExportObjectKey(A, E, 'exe' as never)).toThrow();
  expect(() => chatExportObjectKey(A, '../x', 'csv')).toThrow();
});

it("refuses another workspace's key and any other kind of object", () => {
  for (const key of [chatExportObjectKey(B, E, 'csv'), `${A}/reports/${E.toLowerCase()}.csv`, `${A}/exports/${E.toLowerCase()}.zip`,
    `${A}/chat-exports/../reports/${E.toLowerCase()}.csv`, `${A}/chat-media/account-${A}/x.zip`, '']) {
    expect(() => assertOwnChatExportKey(A, key), key).toThrow('another workspace');
    expect(() => chatExportSink(A, key, 'text/csv')).toThrow('another workspace');
  }
});

const configure = () => {
  for (const name of ['S3_ENDPOINT', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) vi.stubEnv(name, 'https://test-only.invalid');
  vi.stubEnv('S3_BUCKET', 'test-only');
  s3.sent = [];
  s3.fail = '';
};
afterEach(() => { vi.unstubAllEnvs(); });

it('streams a file in parts of at least 8 MB and shows it only when it is complete', async () => {
  configure();
  const key = chatExportObjectKey(A, E, 'zip');
  const sink = chatExportSink(A, key, 'application/zip');
  const chunk = new Uint8Array(3 * 1024 * 1024);
  for (let i = 0; i < 4; i++) await sink.write(chunk);
  expect(s3.sent.map((c) => c.name)).toEqual(['CreateMultipartUploadCommand', 'UploadPartCommand']);
  expect(await sink.finish()).toBe(4 * chunk.length);
  expect(s3.sent.map((c) => c.name).slice(2)).toEqual(['UploadPartCommand', 'CompleteMultipartUploadCommand']);
  expect(s3.sent[0].input).toEqual({ Bucket: 'test-only', Key: key, ContentType: 'application/zip' });
  expect(s3.sent.filter((c) => c.name === 'UploadPartCommand').map((c) => (c.input.Body as Buffer).length)).toEqual([3 * chunk.length, chunk.length]);
  expect(s3.sent[3].input).toMatchObject({ Key: key, UploadId: 'up-1', MultipartUpload: { Parts: [{ ETag: 'etag-1', PartNumber: 1 }, { ETag: 'etag-2', PartNumber: 2 }] } });
});

it('aborts a started upload, and nothing when none was started', async () => {
  configure();
  const sink = chatExportSink(A, chatExportObjectKey(A, E, 'csv'), 'text/csv');
  await sink.abort();
  expect(s3.sent).toEqual([]);
  s3.fail = 'CompleteMultipartUploadCommand';
  await sink.write(new Uint8Array([1]));
  await expect(sink.finish()).rejects.toThrow('storage down');
  await sink.abort();
  expect(s3.sent.at(-1)).toMatchObject({ name: 'AbortMultipartUploadCommand', input: { UploadId: 'up-1' } });
});
