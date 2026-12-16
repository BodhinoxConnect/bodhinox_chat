import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// v2.0-a: a `calls` change takes its own branch while WHATSAPP_CALLING_ENABLED is on, so call statuses never reach
// message status handling; with the switch off the old path runs exactly as before.
const h = vi.hoisted(() => ({ applyProviderStatus: vi.fn(), handleCallsChange: vi.fn(), recordUnroutableWebhook: vi.fn() }));
vi.mock('@/lib/repositories/routing', () => ({
  resolveWhatsAppAccount: async () => '11111111-1111-4111-8111-111111111111',
  resolveWabaAccount: async () => null,
  recordUnroutableWebhook: h.recordUnroutableWebhook,
}));
vi.mock('@/lib/whatsapp/ingest', () => ({ applyProviderStatus: h.applyProviderStatus, ingestInboundMessage: vi.fn() }));
vi.mock('@/lib/jobs/queue', () => ({ enqueueJob: vi.fn() }));
vi.mock('@/lib/whatsapp/calling/call-webhook', () => ({ handleCallsChange: h.handleCallsChange }));

import { processWebhook } from './process-webhook';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const value = {
  messaging_product: 'whatsapp',
  metadata: { phone_number_id: '1000000001' },
  calls: [{ id: 'wacid.A', from: '15551230000', event: 'connect', timestamp: '1801000000', direction: 'USER_INITIATED' }],
  statuses: [{ id: 'wacid.A', type: 'call', status: 'ACCEPTED', timestamp: '1801000005', recipient_id: '15551230000' }],
};
const delivery = { entry: [{ id: 'WABA-1', changes: [{ field: 'calls', value }] }] } as unknown as Parameters<typeof processWebhook>[0];

beforeEach(() => {
  vi.clearAllMocks();
  h.applyProviderStatus.mockResolvedValue(undefined);
  h.handleCallsChange.mockResolvedValue({ handled: true, event: null });
  h.recordUnroutableWebhook.mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('calls webhook branch', () => {
  it('with the switch on: handled once by the calls branch and never by message status handling', async () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    await processWebhook(delivery);
    expect(h.handleCallsChange).toHaveBeenCalledTimes(1);
    expect(h.handleCallsChange.mock.calls[0][0]).toEqual({ accountId: ACCOUNT, phoneNumberId: '1000000001', value });
    expect(h.applyProviderStatus).not.toHaveBeenCalled();
    expect(h.recordUnroutableWebhook).not.toHaveBeenCalled();
  });

  it('records an unhandled change by its event name only', async () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    h.handleCallsChange.mockResolvedValueOnce({ handled: false, event: 'CALL_NOT_ENABLED' });
    await processWebhook(delivery);
    expect(h.recordUnroutableWebhook).toHaveBeenCalledWith({
      field: 'calls', entryId: 'WABA-1', phoneNumberId: '1000000001', event: 'CALL_NOT_ENABLED', reason: 'unhandled',
    });
    expect(h.applyProviderStatus).not.toHaveBeenCalled();
  });

  it('with the switch off: the calls branch never runs and the old path is unchanged', async () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    await processWebhook(delivery);
    expect(h.handleCallsChange).not.toHaveBeenCalled();
    // Before v2.0-a a calls change was routed like messages and its statuses[] went to the status handler.
    expect(h.applyProviderStatus).toHaveBeenCalledTimes(1);
    expect(h.applyProviderStatus.mock.calls[0][0]).toBe(ACCOUNT);
    expect(h.applyProviderStatus.mock.calls[0][1]).toMatchObject({ id: 'wacid.A', status: 'ACCEPTED' });
  });
});
