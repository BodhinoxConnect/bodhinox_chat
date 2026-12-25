// reportFileSink (v1.3-n) against a mocked S3 client.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const s3 = vi.hoisted(() => ({ sent: [] as { name: string; input: Record<string, unknown> }[] }));
vi.mock('@aws-sdk/client-s3', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-s3')>()),
  S3Client: class {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = command.constructor.name;
      s3.sent.push({ name, input: command.input });
      if (name === 'CreateMultipartUploadCommand') return { UploadId: 'up-1' };
      if (name === 'UploadPartCommand') return { ETag: `etag-${command.input.PartNumber}` };
      return {};
    }
  },
}));

import { REPORT_PART_BYTES, reportContentType, reportFileSink, reportObjectKey } from './report-storage';

const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222', R = '33333333-3333-4333-8333-333333333333';
const key = reportObjectKey(A, R, 'csv');
const MB = 1024 * 1024;
const names = () => s3.sent.map((c) => c.name);

describe('reportFileSink', () => {
  beforeEach(() => {
    s3.sent.length = 0;
    for (const name of ['S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'])
      vi.stubEnv(name, name === 'S3_ENDPOINT' ? 'https://s3.example.test' : 'test-only');
  });

  it('uploads parts of at least 8 MiB except the last and completes them in order', async () => {
    const sink = reportFileSink(A, key);
    for (let i = 0; i < 7; i++) await sink.write(new Uint8Array(3 * MB).fill(i));
    expect(await sink.finish()).toBe(21 * MB);
    expect(names()).toEqual(['CreateMultipartUploadCommand', 'UploadPartCommand', 'UploadPartCommand', 'UploadPartCommand', 'CompleteMultipartUploadCommand']);
    const parts = s3.sent.filter((c) => c.name === 'UploadPartCommand').map((c) => (c.input.Body as Uint8Array).byteLength);
    expect(parts).toEqual([9 * MB, 9 * MB, 3 * MB]);
    expect(Math.min(...parts.slice(0, -1))).toBeGreaterThanOrEqual(REPORT_PART_BYTES);
    expect(s3.sent.at(-1)!.input.MultipartUpload).toEqual({ Parts: [1, 2, 3].map((n) => ({ ETag: `etag-${n}`, PartNumber: n })) });
    expect(s3.sent.every((c) => c.input.Key === key)).toBe(true);
  });

  it('discards a started upload on abort and sends nothing when none started', async () => {
    const started = reportFileSink(A, key);
    await started.write(new Uint8Array(9 * MB));
    await started.abort();
    expect(names().at(-1)).toBe('AbortMultipartUploadCommand');
    s3.sent.length = 0;
    const small = reportFileSink(A, key);
    await small.write(new Uint8Array(10));
    await small.abort();
    expect(s3.sent).toEqual([]);
  });

  it("refuses another workspace's key", () => {
    expect(() => reportFileSink(B, key)).toThrow();
    expect(s3.sent).toEqual([]);
  });
});

describe('Excel files (v3.0-e)', () => {
  it('have their own key and content type, and stay inside the workspace', () => {
    expect(reportObjectKey(A, R, 'xlsx')).toBe(`${A}/reports/${R}.xlsx`);
    expect(reportContentType('xlsx')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(() => reportObjectKey(A, R, 'exe' as never)).toThrow();
    expect(() => reportFileSink(B, reportObjectKey(A, R, 'xlsx'))).toThrow();
    expect(() => reportFileSink(A, `${A}/reports/${R}.xls`)).toThrow();
  });
});
