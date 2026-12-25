// The order of steps around the two outside calls: no address without its row, no lock while storage answers. The SQL
// and the stored results are tested in internal-api.integration.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ steps: [] as string[], rows: [] as unknown[][], locked: { ok: true } as Record<string, unknown>, configured: true }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => 'worker' }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (context: { accountId: string }, fn: (tx: unknown) => Promise<unknown>, db: unknown) => {
    h.steps.push(`begin ${context.accountId} ${db}`);
    const result = await fn({ $queryRaw: async () => h.rows.shift() ?? [] });
    h.steps.push('commit');
    return result;
  },
}));
vi.mock('@/lib/storage/policy', () => ({ voiceRecordingKey: (account: string, id: string) => `${account}/${id}` }));
vi.mock('@/lib/storage/server', () => ({
  storageConfigured: () => h.configured,
  privateUploadUrl: vi.fn(async (key: string) => { h.steps.push(`sign ${key}`); return { url: 'https://upload.test/x', headers: { a: 'b' } }; }),
  privateObjectSize: vi.fn(),
}));
vi.mock('./call-tokens', () => ({ lockCallAndToken: async () => h.locked }));
vi.mock('./internal-http', () => ({
  outsideVoiceGate: async (work: () => Promise<unknown>) => {
    h.steps.push('gate given back');
    const result = await work(); // The real one does not take its place back after an error, so none may leave here.
    h.steps.push('gate taken');
    return result;
  },
  VoiceRefusal: class extends Error { constructor(readonly status: number, readonly code: string) { super(code); } },
}));

import { privateObjectSize, privateUploadUrl } from '@/lib/storage/server';
import { checkUpload, createRecordingUpload } from './recording-upload';

const ref = { accountId: 'acc', tokenId: 'tok', hash: 'h' };
const body = { content_type: 'audio/ogg' as const, bytes: 500, sha256: 'ab'.repeat(32) };
const size = vi.mocked(privateObjectSize);

beforeEach(() => { Object.assign(h, { steps: [], rows: [], configured: true, locked: { ok: true, call: { id: 'call' }, token: {} } }); });

describe('createRecordingUpload', () => {
  it('signs only after the row is committed, for the key of the token\'s workspace', async () => {
    h.rows = [[{ recording_mode: 'on' }], [{ id: 'rec', expires_ms: 42 }]];
    expect(await createRecordingUpload(ref, body)).toEqual({ upload_url: 'https://upload.test/x', headers: { a: 'b' }, expires_at_ms: 42 });
    expect(h.steps).toEqual(['begin acc worker', 'commit', 'sign acc/rec']);
    expect(vi.mocked(privateUploadUrl).mock.calls[0][1]).toEqual({ contentType: 'audio/ogg', bytes: 500, sha256: body.sha256, expiresIn: 600 });
  });
  it.each([
    ['the token is refused', { locked: { ok: false, status: 401, code: 'token_revoked' } }, { status: 401, code: 'token_revoked' }],
    ['recording is off', { rows: [[{ recording_mode: 'off' }]] }, { status: 409, code: 'recording_off' }],
    ['nobody set voice up', { rows: [[]] }, { status: 409, code: 'recording_off' }],
    ['storage is not configured', { rows: [[{ recording_mode: 'on' }]], configured: false }, { status: 503, code: 'storage_unavailable' }],
    ['the recording is ready', { rows: [[{ recording_mode: 'on' }], []] }, { status: 409, code: 'recording_done' }],
  ])('gives no address when %s', async (_name, state, error) => {
    Object.assign(h, state);
    await expect(createRecordingUpload(ref, body)).rejects.toMatchObject(error);
    expect(privateUploadUrl).not.toHaveBeenCalled();
  });
});

describe('checkUpload', () => {
  it('asks storage outside the transaction and compares with the declared size', async () => {
    size.mockImplementation(async () => { h.steps.push('head'); return 500; });
    h.rows = [[{ id: 'rec', byte_size: 500 }]];
    expect(await checkUpload(ref)).toEqual({ recordingId: 'rec', declared: 500, complete: true });
    expect(h.steps).toEqual(['begin acc worker', 'commit', 'gate given back', 'head', 'gate taken']);
    for (const other of [499, null]) {
      size.mockResolvedValue(other);
      h.rows = [[{ id: 'rec', byte_size: 500 }]];
      expect(await checkUpload(ref)).toMatchObject({ complete: false });
    }
  });
  it('decides nothing when storage gives no answer, or when nothing is pending', async () => {
    size.mockRejectedValue(new Error('down'));
    h.rows = [[{ id: 'rec', byte_size: 500 }]];
    expect(await checkUpload(ref)).toBeNull();
    expect(h.steps.at(-1)).toBe('gate taken');
    size.mockClear();
    expect(await checkUpload(ref)).toBeNull();
    expect(size).not.toHaveBeenCalled();
  });
});
