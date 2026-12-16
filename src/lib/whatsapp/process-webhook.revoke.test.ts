import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// v1.1-r: a customer's delete notice takes its own branch while WHATSAPP_MESSAGE_DELETE_ENABLED is on, before any
// contact, conversation or message. With the switch off it takes the old path (covered on PostgreSQL in
// message-revoke.integration.test.ts).
const { ACCOUNT, NUMBER, ...h } = vi.hoisted(() => ({
  ACCOUNT: '11111111-1111-4111-8111-111111111111', NUMBER: '22222222-2222-4222-8222-222222222222',
  revoke: vi.fn(), rpc: vi.fn(), ingest: vi.fn(), unroutable: vi.fn(), find: vi.fn(),
}));
vi.mock('@/lib/repositories/routing', () => ({
  resolveWhatsAppAccount: async () => ACCOUNT, resolveWabaAccount: async () => null, recordUnroutableWebhook: h.unroutable,
}));
vi.mock('@/lib/whatsapp/ingest', () => ({ applyProviderStatus: vi.fn(), ingestInboundMessage: h.ingest }));
vi.mock('@/lib/jobs/queue', () => ({ enqueueJob: vi.fn() }));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'token' }));
vi.mock('@/lib/whatsapp/message-revoke', () => ({ applyCustomerRevoke: h.revoke }));
// Looking a contact up is the first step of the ordinary path.
vi.mock('@/lib/contacts/dedupe', () => ({ findExistingContact: h.find, isUniqueViolation: () => false }));
vi.mock('@/lib/data/admin', () => {
  const config = { id: NUMBER, account_id: ACCOUNT, user_id: 'u', access_token: 'x', verify_token: 'x', phone_number_id: '1', status: 'connected', mirror_inbound_media: false };
  const chain: Record<string, unknown> = {};
  for (const name of ['from', 'select', 'eq', 'is', 'limit', 'order', 'update']) chain[name] = () => chain;
  for (const name of ['single', 'maybeSingle']) chain[name] = async () => ({ data: config, error: null });
  chain.then = (resolve: (value: unknown) => void) => resolve({ data: [config], error: null });
  return { createAdminClient: () => chain };
});

import { processWebhook } from './process-webhook';

const send = (message: object) => processWebhook({ entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
  messaging_product: 'whatsapp', metadata: { phone_number_id: '1' }, messages: [{ id: 'wamid.notice', timestamp: '1801000000', ...message }],
} }] }] } as unknown as Parameters<typeof processWebhook>[0]);
const revoke = { from: '15551230000', type: 'revoke', revoke: { original_message_id: 'wamid.original' } };

beforeEach(() => {
  vi.clearAllMocks();
  h.revoke.mockResolvedValue('tombstoned');
  h.find.mockRejectedValue(new Error('ordinary path'));
  h.unroutable.mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('customer delete notice', () => {
  it('switch on: names the workspace, number, original message and sender, and reaches nothing else', async () => {
    vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', 'true');
    await send(revoke);
    expect(h.revoke).toHaveBeenCalledTimes(1);
    expect(h.revoke.mock.calls[0][0]).toMatchObject({
      accountId: ACCOUNT, whatsappConfigId: NUMBER, originalMessageId: 'wamid.original',
      identity: { phone: '15551230000' }, at: new Date(1801000000 * 1000),
    });
    expect(h.find).not.toHaveBeenCalled();
    expect(h.ingest).not.toHaveBeenCalled();
  });

  it('switch on: a notice with no sender is recorded as unroutable, as before', async () => {
    vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', 'true');
    await send({ ...revoke, from: undefined });
    expect(h.revoke).not.toHaveBeenCalled();
    expect(h.unroutable).toHaveBeenCalledTimes(1);
  });

  it('switch off, or another message type: the ordinary path', async () => {
    await expect(send(revoke)).rejects.toThrow('ordinary path');
    vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', 'true');
    await expect(send({ from: '15551230000', type: 'text', text: { body: 'hi' } })).rejects.toThrow('ordinary path');
    expect(h.revoke).not.toHaveBeenCalled();
  });
});
