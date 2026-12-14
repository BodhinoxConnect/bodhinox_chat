// sendTemplateOnce: a flow's template gets the bounded rate-limit retry with a fresh consent check;
// a rule's template keeps one plain dispatchOnce.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  dispatch: vi.fn(),
  engine: vi.fn(),
  consent: { opted_out_at: null as string | null, blocked_at: null as string | null },
  record: vi.fn(async () => {}),
}));
vi.mock('@/lib/jobs/dispatch', async (original) => ({ ...(await original<typeof import('@/lib/jobs/dispatch')>()), dispatchOnce: h.dispatch }));
vi.mock('@/lib/automations/meta-send', () => ({ engineSendTemplate: h.engine }));
vi.mock('@/lib/whatsapp/send-retry-log', () => ({ recordSendRetry: h.record }));
vi.mock('@/lib/flows/admin-client', () => ({
  databaseAdmin: () => {
    const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data: h.consent, error: null }) };
    return { from: () => chain };
  },
}));
vi.useFakeTimers({ toFake: ['setTimeout'] });

import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { sendTemplateOnce } from './send';

const args = { accountId: 'acct', userId: 'u', conversationId: 'conv', contactId: 'contact', templateName: 't', language: 'en' } as unknown as Parameters<typeof sendTemplateOnce>[1];
const throttle = () => new MetaApiError('Rate limit hit', { code: 130429, httpStatus: 400 });

async function settle<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  await vi.runAllTimersAsync();
  return promise;
}

describe('sendTemplateOnce', () => {
  beforeEach(() => {
    h.dispatch.mockReset();
    h.record.mockClear();
    h.consent = { opted_out_at: null, blocked_at: null };
  });

  it("retries a flow template's rate-limit refusal", async () => {
    h.dispatch.mockRejectedValueOnce(throttle()).mockResolvedValueOnce({ whatsapp_message_id: 'wamid.1' });
    expect(await settle(sendTemplateOnce('flow:run:node:0:0', args))).toEqual({ whatsapp_message_id: 'wamid.1' });
    expect(h.dispatch.mock.calls.map((c) => c[3])).toEqual([{ retryRejected: false }, { retryRejected: true }]);
  });

  it('stops when the contact opted out during the wait', async () => {
    const refusal = throttle();
    h.dispatch.mockImplementationOnce(async () => { h.consent = { opted_out_at: new Date().toISOString(), blocked_at: null }; throw refusal; });
    await expect(settle(sendTemplateOnce('flow:run:node:0:0', args))).rejects.toBe(refusal);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.record).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'stopped', reasonCode: 'opted_out' }));
  });

  it("calls dispatchOnce exactly once for a rule's template", async () => {
    const refusal = throttle();
    h.dispatch.mockRejectedValueOnce(refusal);
    await expect(settle(sendTemplateOnce('automation:log:step', args))).rejects.toBe(refusal);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.dispatch.mock.calls[0][3]).toBeUndefined();
    expect(h.record).not.toHaveBeenCalled();
  });
});
