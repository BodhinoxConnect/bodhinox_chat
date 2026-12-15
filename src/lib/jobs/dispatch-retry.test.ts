// dispatchWithTransientRetry: bounded, intent-safe automatic retry of rate-limited WhatsApp sends.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  dispatch: vi.fn(),
  record: vi.fn<(event: Record<string, unknown>) => Promise<void>>(async () => {}),
  lease: vi.fn(() => {}),
}));
vi.mock('./dispatch', async (original) => ({ ...(await original<typeof import('./dispatch')>()), dispatchOnce: h.dispatch }));
vi.mock('@/lib/whatsapp/send-retry-log', () => ({ recordSendRetry: h.record }));
vi.mock('./lease', async (original) => ({ ...(await original<typeof import('./lease')>()), assertJobLease: h.lease }));

import { UncertainDispatchError } from './dispatch';
import { dispatchWithTransientRetry } from './dispatch-retry';
import { MetaApiError } from '@/lib/whatsapp/meta-api';

const throttle = (code = 130429) => new MetaApiError('Rate limit hit', { code, httpStatus: 400 });
const send = async () => ({ id: 'wamid.1' });
const sleeps: number[] = [];
const base = { source: 'flow' as const, conversationId: 'conv', providerMessageId: (r: { id: string }) => r.id,
  sleep: async (ms: number) => { sleeps.push(ms); } };
const rows = () => h.record.mock.calls.map(([e]) => `${e.outcome}#${e.attempt}:${e.reasonCode}`);
const flags = () => h.dispatch.mock.calls.map((c) => (c[3] as { retryRejected: boolean }).retryRejected);

describe('dispatchWithTransientRetry', () => {
  beforeEach(() => {
    h.dispatch.mockReset();
    h.record.mockReset().mockResolvedValue(undefined);
    h.lease.mockReset();
    sleeps.length = 0;
  });

  it('passes a first-try success straight through with no rows', async () => {
    h.dispatch.mockResolvedValueOnce({ id: 'wamid.1' });
    expect(await dispatchWithTransientRetry('acct', 'k', send, base)).toEqual({ id: 'wamid.1' });
    expect(flags()).toEqual([false]);
    expect(h.record).not.toHaveBeenCalled();
  });

  it('retries a rate-limit refusal at most twice, then rethrows it with a gave_up row', async () => {
    const refusal = throttle();
    h.dispatch.mockRejectedValue(refusal);
    await expect(dispatchWithTransientRetry('acct', 'k', send, base)).rejects.toBe(refusal);
    expect(flags()).toEqual([false, true, true]);
    expect(sleeps).toEqual([1500, 4000]);
    expect(rows()).toEqual(['retrying#1:meta_130429', 'retrying#2:meta_130429', 'gave_up#2:meta_130429']);
  });

  it('records sent with the provider id after a successful retry', async () => {
    h.dispatch.mockRejectedValueOnce(throttle(131056)).mockResolvedValueOnce({ id: 'wamid.9' });
    expect(await dispatchWithTransientRetry('acct', 'k', send, base)).toEqual({ id: 'wamid.9' });
    expect(rows()).toEqual(['retrying#1:meta_131056', 'sent#1:meta_131056']);
    expect(h.record.mock.calls[1][0]).toMatchObject({ providerMessageId: 'wamid.9', conversationId: 'conv', source: 'flow' });
  });

  it('never retries a permanent refusal', async () => {
    const refusal = new MetaApiError('Re-engagement message', { code: 131047, httpStatus: 400 });
    h.dispatch.mockRejectedValueOnce(refusal);
    await expect(dispatchWithTransientRetry('acct', 'k', send, base)).rejects.toBe(refusal);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.record).not.toHaveBeenCalled();
  });

  it('never retries an ambiguous outcome', async () => {
    h.dispatch.mockRejectedValueOnce(new UncertainDispatchError());
    await expect(dispatchWithTransientRetry('acct', 'k', send, base)).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.record).not.toHaveBeenCalled();
  });

  it('stops at an ambiguous retry and rethrows UncertainDispatchError', async () => {
    h.dispatch.mockRejectedValueOnce(throttle()).mockRejectedValueOnce(new UncertainDispatchError());
    await expect(dispatchWithTransientRetry('acct', 'k', send, base)).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    expect(rows()).toEqual(['retrying#1:meta_130429', 'stopped#1:outcome_uncertain']);
  });

  it('stops before any re-send when the recheck gives a reason, rethrowing the original refusal', async () => {
    const refusal = throttle();
    h.dispatch.mockRejectedValueOnce(refusal);
    await expect(dispatchWithTransientRetry('acct', 'k', send, { ...base, recheck: async () => 'opted_out' })).rejects.toBe(refusal);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(['retrying#1:meta_130429', 'stopped#1:opted_out']);
  });

  it('treats a failing recheck as a stop', async () => {
    const refusal = throttle();
    h.dispatch.mockRejectedValueOnce(refusal);
    await expect(dispatchWithTransientRetry('acct', 'k', send, { ...base, recheck: async () => { throw new Error('db'); } })).rejects.toBe(refusal);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(['retrying#1:meta_130429', 'stopped#1:recheck_failed']);
  });

  it('a lost job lease after the wait prevents the re-send', async () => {
    h.dispatch.mockRejectedValueOnce(throttle());
    h.lease.mockImplementation(() => { throw new Error('Job lease lost'); });
    await expect(dispatchWithTransientRetry('acct', 'k', send, base)).rejects.toThrow('Job lease lost');
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(['retrying#1:meta_130429', 'stopped#1:lease_lost']);
  });

  it('a failing provider-id reader does not change the result', async () => {
    h.record.mockImplementation(async () => undefined);
    h.dispatch.mockRejectedValueOnce(throttle()).mockResolvedValueOnce({ id: 'wamid.2' });
    expect(await dispatchWithTransientRetry('acct', 'k', send, { ...base, providerMessageId: () => { throw new Error('x'); } }))
      .toEqual({ id: 'wamid.2' });
    expect(h.record.mock.calls[1][0]).toMatchObject({ outcome: 'sent', providerMessageId: null });
  });
});
