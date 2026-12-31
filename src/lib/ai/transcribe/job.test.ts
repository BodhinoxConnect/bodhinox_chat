// v1.5-a: the transcription job and the inbound enqueue around a fake database and provider. Real SQL: message-transcripts.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: [] as unknown[], available: vi.fn(), offered: vi.fn(), finish: vi.fn(), load: vi.fn(), transcribe: vi.fn(), tx: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.tx }));
vi.mock('./repo', () => ({ transcriptsAvailable: h.available, transcribeOffered: h.offered, finishTranscript: h.finish }));
vi.mock('@/lib/media/load-message-media', () => ({ loadMessageMedia: h.load }));
vi.mock('./index', async () => ({ ...(await vi.importActual<object>('./errors')), transcribeAudio: h.transcribe }));

import { enqueueTranscriptionForInbound } from './enqueue';
import { TranscribeError } from './errors';
import { handleTranscribeAudioJob } from './job';

const ID = '11111111-1111-4111-8111-111111111111';
const SPOKEN = 'my card number is secret';
const payload = { messageId: ID, conversationId: ID, request: 1 };
const run = (attempts = 1) => handleTranscribeAudioJob(ID, payload, { attempts, maxAttempts: 3, jobId: 'job-1' });
const result = { text: SPOKEN, language: 'en', provider: 'openai', model: 'm', durationSeconds: 4 };
let logged: ReturnType<typeof vi.spyOn>[];

beforeEach(() => {
  h.rows = [{ media_url: '/api/whatsapp/media/1', conversation_id: ID }];
  h.tx.mockReset().mockImplementation(async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async () => h.rows }));
  h.available.mockReset().mockResolvedValue(true);
  h.offered.mockReset().mockReturnValue(true);
  h.finish.mockReset().mockResolvedValue(true);
  h.load.mockReset().mockResolvedValue(new Uint8Array(1));
  h.transcribe.mockReset().mockResolvedValue(result);
  logged = (['info', 'warn', 'error', 'log'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
});
afterEach(() => {
  expect(JSON.stringify(logged.flatMap((spy) => spy.mock.calls))).not.toContain('secret');
  vi.restoreAllMocks();
});

describe('handleTranscribeAudioJob', () => {
  it('stores what was said, metered under the job', async () => {
    await run();
    expect(h.transcribe).toHaveBeenCalledWith(expect.objectContaining({ accountId: ID, sourceKey: 'task:job-1', conversationId: ID }));
    expect(h.finish).toHaveBeenCalledExactlyOnceWith(ID, ID, 1, { ...result, status: 'ready' });
    h.transcribe.mockResolvedValue({ ...result, text: '' });
    await run();
    expect(h.finish.mock.calls[1][3]).toMatchObject({ status: 'empty' });
  });

  it('does nothing when the row is finished, gone or asked for again, or the payload is not one', async () => {
    h.rows = [];
    await run();
    await handleTranscribeAudioJob(ID, { messageId: 'x' }, { attempts: 1, maxAttempts: 3, jobId: 'j' });
    expect(h.load).not.toHaveBeenCalled();
    expect(h.finish).not.toHaveBeenCalled();
  });

  it('ends without a download when the switch was turned off or the media is gone', async () => {
    h.available.mockResolvedValueOnce(false);
    await run();
    h.rows = [{ media_url: null, conversation_id: ID }];
    await run();
    expect(h.finish.mock.calls.map((c) => c[3].errorCode)).toEqual(['switched_off', 'media_missing']);
    expect(h.load).not.toHaveBeenCalled();
  });

  it('stores a permanent failure at once', async () => {
    h.load.mockRejectedValue(new TranscribeError('media_expired'));
    await run();
    expect(h.finish).toHaveBeenCalledWith(ID, ID, 1, { status: 'failed', errorCode: 'media_expired' });
  });

  it('retries a transient failure and stores it on the last attempt', async () => {
    h.transcribe.mockRejectedValue(new TranscribeError('timeout'));
    await expect(run(1)).rejects.toThrow('Voice note not written out: timeout');
    expect(h.finish).not.toHaveBeenCalled();
    await run(3);
    expect(h.finish).toHaveBeenCalledWith(ID, ID, 1, { status: 'failed', errorCode: 'timeout' });
  });

  it('never repeats a database error, which can hold the text', async () => {
    h.transcribe.mockRejectedValueOnce(new Error(`row ${SPOKEN}`));
    await expect(run()).rejects.toThrow(/^Voice note not written out: unavailable$/);
    h.finish.mockRejectedValueOnce(new Error(`failing row contains ${SPOKEN}`));
    await expect(run()).rejects.toThrow(/^Voice note transcript not stored$/);
  });
});

describe('enqueueTranscriptionForInbound', () => {
  it('queues nothing while the feature is not offered or the workspace has it off', async () => {
    h.offered.mockReturnValueOnce(false);
    expect(await enqueueTranscriptionForInbound(ID, ID)).toBe(false);
    expect(h.tx).not.toHaveBeenCalled();
    h.available.mockResolvedValueOnce(false);
    expect(await enqueueTranscriptionForInbound(ID, ID)).toBe(false);
    expect(h.tx).toHaveBeenCalledOnce();
  });

  it('returns false on a database error instead of throwing', async () => {
    h.tx.mockRejectedValue(new Error(`down ${SPOKEN}`));
    expect(await enqueueTranscriptionForInbound(ID, ID)).toBe(false);
  });
});
