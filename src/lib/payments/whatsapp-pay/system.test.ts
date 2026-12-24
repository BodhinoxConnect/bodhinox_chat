import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ create: vi.fn(), existing: vi.fn(), stop: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: (_c: unknown, op: (tx: unknown) => unknown) => op({ $queryRaw: async () => [] }) }));
vi.mock('@/lib/whatsapp/bot-pause', () => ({ automatedSendStopReason: h.stop }));
vi.mock('./requests', () => ({
  PAY_CANCEL_JOB: 'payments.whatsapp_pay_cancel', createWhatsAppPayRequest: h.create, selectPayRequestByReference: h.existing,
  selectPayRequestById: vi.fn(), toView: (row: { id: string; status: string }) => ({ id: row.id, status: row.status }),
}));

import { WhatsAppPayError } from './errors';
import { WA_PAY_REFERENCE } from './payload';
import { appointmentPayInChatReference, checkoutPayInChatReference, flowPayInChatReference, requestPayInChat, type PayInChatInput } from './system';

const input: PayInChatInput = {
  accountId: 'a', conversationId: 'c', referenceId: flowPayInChatReference('run', 'pay', 1), currency: 'INR', flowRunId: 'run', nodeKey: 'pay',
  bill: { amountMinor: 49_900, description: 'Consult' }, message: 'Please pay', expireBy: new Date(Date.now() + 3_600_000),
};
const row = (status: string, over: Record<string, unknown> = {}) => ({ id: 'r1', account_id: 'a', status, failure_code: null, order_id: null, appointment_id: null, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WHATSAPP_PAY_ENABLED', 'true');
  h.existing.mockResolvedValue(null);
  h.stop.mockResolvedValue(null);
  h.create.mockResolvedValue({ request: { id: 'r1', status: 'sent' }, outcome: 'created', send: { status: 'sent', message_id: 'm' } });
});
afterEach(() => vi.unstubAllEnvs());

describe('requestPayInChat', () => {
  it('sends once and reports the bubble as sent', async () => {
    expect(await requestPayInChat(input)).toMatchObject({ kind: 'sent', request: { id: 'r1' } });
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.create.mock.calls[0][0]).toMatchObject({ amountMinor: 49_900, manual: false, system: { referenceId: input.referenceId, flowRunId: 'run', nodeKey: 'pay' } });
  });

  it('with the switch off uses the link and never asks, but keeps what was already sent', async () => {
    vi.stubEnv('WHATSAPP_PAY_ENABLED', '');
    expect(await requestPayInChat(input)).toEqual({ kind: 'use_link', reason: 'disabled' });
    h.existing.mockResolvedValue(row('sent'));
    expect(await requestPayInChat(input)).toMatchObject({ kind: 'sent' });
    for (const status of ['claimed', 'unknown']) {
      h.existing.mockResolvedValue(row(status));
      expect(await requestPayInChat(input)).toMatchObject({ kind: 'uncertain' });
    }
    expect(h.create).not.toHaveBeenCalled();
  });

  it.each([
    ['paid', 'paid', 'paid'], ['expired', 'expired', 'expired'], ['cancelled', 'expired', 'cancelled'], ['failed', 'failed', 'failed'],
  ])('answers settled for a request already %s', async (status, outcome, said) => {
    h.existing.mockResolvedValue(row(status));
    expect(await requestPayInChat(input)).toMatchObject({ kind: 'settled', outcome, status: said });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('uses the link after Meta refused the message, now or earlier', async () => {
    h.existing.mockResolvedValue(row('rejected'));
    expect(await requestPayInChat(input)).toEqual({ kind: 'use_link', reason: 'meta_rejected' });
    expect(h.create).not.toHaveBeenCalled();
    h.existing.mockResolvedValue(null);
    h.create.mockResolvedValue({ request: { id: 'r1', status: 'rejected' }, outcome: 'created', send: { status: 'rejected' } });
    expect(await requestPayInChat(input)).toEqual({ kind: 'use_link', reason: 'meta_rejected' });
  });

  it('is uncertain, never a link, when the send is unclear or another attempt holds the reference', async () => {
    h.create.mockResolvedValueOnce({ request: { id: 'r1', status: 'unknown' }, outcome: 'created', send: { status: 'uncertain' } });
    expect(await requestPayInChat(input)).toMatchObject({ kind: 'uncertain', request: { id: 'r1' } });
    h.create.mockRejectedValueOnce(new WhatsAppPayError('reference_conflict'));
    expect(await requestPayInChat(input)).toEqual({ kind: 'uncertain', request: null });
    // An earlier attempt's bubble may be out: a refusal now does not make a link safe.
    h.existing.mockResolvedValue(row('unknown'));
    h.create.mockRejectedValueOnce(new WhatsAppPayError('window_closed'));
    expect(await requestPayInChat(input)).toMatchObject({ kind: 'uncertain', request: { id: 'r1' } });
  });

  it('uses the link when refused before anything was written; a programming error is not swallowed', async () => {
    h.create.mockRejectedValueOnce(new WhatsAppPayError('instrument_exists'));
    expect(await requestPayInChat(input)).toEqual({ kind: 'use_link', reason: 'instrument_exists' });
    h.create.mockRejectedValueOnce(new TypeError('bug'));
    await expect(requestPayInChat(input)).rejects.toBeInstanceOf(TypeError);
  });

  it('uses the link for another currency and for a stopped automation, without asking', async () => {
    expect(await requestPayInChat({ ...input, currency: 'USD' })).toEqual({ kind: 'use_link', reason: 'currency_not_supported' });
    h.stop.mockResolvedValue('workspace_suspended');
    expect(await requestPayInChat(input)).toEqual({ kind: 'use_link', reason: 'workspace_suspended' });
    expect(h.create).not.toHaveBeenCalled();
  });
});

describe('references', () => {
  it('are valid, deterministic and differ by subject and attempt', () => {
    const all = [flowPayInChatReference('r', 'pay', 1), flowPayInChatReference('r', 'pay', 2), appointmentPayInChatReference('r', 1), checkoutPayInChatReference('r', 1)];
    for (const reference of all) expect(reference).toMatch(WA_PAY_REFERENCE);
    expect(new Set(all).size).toBe(4);
    expect(flowPayInChatReference('r', 'pay', 1)).toBe(all[0]);
  });
});
