import { describe, expect, it } from 'vitest';
import { decidePayInChat, type PayInChatFacts } from './eligibility';

const good: PayInChatFacts = {
  enabled: true, channel: 'whatsapp', blocked: false, windowOpen: true, numberConnected: true, hasTarget: true,
  config: { enabled: true, verified_status: 'active', goods_type: 'digital-goods' }, razorpayConnected: true,
  currency: 'INR', amountMinor: 49900, hasBeneficiary: false,
};
const reason = (patch: Partial<PayInChatFacts>) => {
  const d = decidePayInChat({ ...good, ...patch });
  return d.mode === 'link' ? d.reason : 'pay_in_chat';
};

describe('decidePayInChat', () => {
  it('allows pay in chat only when everything holds', () => {
    expect(decidePayInChat(good)).toEqual({ mode: 'pay_in_chat' });
    expect(reason({ channel: null })).toBe('pay_in_chat');
    expect(reason({ currency: undefined, amountMinor: undefined })).toBe('pay_in_chat');
  });

  it.each([
    [{ enabled: false }, 'disabled'],
    [{ channel: 'instagram' }, 'not_whatsapp'],
    [{ blocked: true }, 'contact_blocked'],
    [{ windowOpen: false }, 'window_closed'],
    [{ numberConnected: false }, 'number_unavailable'],
    [{ hasTarget: false }, 'no_address'],
    [{ config: null }, 'not_configured'],
    [{ config: { ...good.config!, enabled: false } }, 'not_configured'],
    [{ config: { ...good.config!, verified_status: 'unchecked' } }, 'config_not_active'],
    [{ config: { ...good.config!, verified_status: 'needs_connecting' } }, 'config_not_active'],
    [{ config: { ...good.config!, verified_status: 'needs_testing' } }, 'config_not_active'],
    [{ razorpayConnected: false }, 'razorpay_not_connected'],
    [{ config: { ...good.config!, goods_type: 'physical-goods' } }, 'needs_shipping_address'],
    [{ currency: 'USD' }, 'currency_not_supported'],
    [{ amountMinor: 50_000_001 }, 'amount_too_large'],
  ] as Array<[Partial<PayInChatFacts>, string]>)('%j -> %s', (patch, expected) => {
    expect(reason(patch)).toBe(expected);
  });

  it('physical goods with a shipping address may pay in chat', () => {
    expect(reason({ config: { ...good.config!, goods_type: 'physical-goods' }, hasBeneficiary: true })).toBe('pay_in_chat');
  });

  it('reports the first failing reason in its fixed order', () => {
    expect(reason({ enabled: false, blocked: true })).toBe('disabled');
    expect(reason({ windowOpen: false, config: null, razorpayConnected: false })).toBe('window_closed');
  });
});
