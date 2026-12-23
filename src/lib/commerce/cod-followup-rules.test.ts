import { describe, expect, it } from 'vitest';
import { codAutoCancelRefusal, codCancelRoute, codFollowupEnabled, staffConfirmedCod, type CodAutoCancelFacts } from './cod-followup-rules';

describe('the COD follow-up rules (v3.1-f)', () => {
  it('is on only for exactly "true"', () => {
    expect(codFollowupEnabled({ COD_FOLLOWUP_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', ' true', 'yes']) expect(codFollowupEnabled({ COD_FOLLOWUP_ENABLED: value })).toBe(false);
  });

  it('knows who may cancel an order', () => {
    for (const source of ['storefront', 'manual', 'whatsapp', 'ai']) expect(codCancelRoute(source)).toBe('own');
    expect(codCancelRoute('woocommerce')).toBe('woocommerce');
    expect(codCancelRoute('shopify')).toBe('tag_only');
  });

  it('takes the tag cod_confirmed on a waiting order as the word of staff', () => {
    expect(staffConfirmedCod({ cod_confirmation: 'pending', tags: ['vip', 'cod_confirmed'] })).toBe(true);
    expect(staffConfirmedCod({ cod_confirmation: 'pending', tags: ['cod_unconfirmed'] })).toBe(false);
    expect(staffConfirmedCod({ cod_confirmation: 'confirmed', tags: ['cod_confirmed'] })).toBe(false);
  });

  it('refuses for every single missing condition, and only then', () => {
    const all: CodAutoCancelFacts = { autoCancel: true, route: 'own', questionSent: true, reminderSent: true, customerReplied: false, orderOpen: true,
      paid: false, shipmentLive: false, prepaidOfferOpen: false, staffHandled: false };
    expect(codAutoCancelRefusal(all)).toBeNull();
    expect(codAutoCancelRefusal({ ...all, route: 'woocommerce' })).toBeNull();
    const cases: [Partial<CodAutoCancelFacts>, string][] = [
      [{ autoCancel: false }, 'auto_cancel_off'], [{ route: 'tag_only' }, 'tag_only_source'], [{ questionSent: false }, 'question_not_sent'],
      [{ reminderSent: false }, 'reminder_not_sent'], [{ customerReplied: true }, 'customer_replied'], [{ orderOpen: false }, 'order_not_open'],
      [{ paid: true }, 'paid'], [{ shipmentLive: true }, 'shipment_live'], [{ prepaidOfferOpen: true }, 'prepaid_offer_open'],
      [{ staffHandled: true }, 'staff_handled'],
    ];
    for (const [fact, code] of cases) expect(codAutoCancelRefusal({ ...all, ...fact })).toBe(code);
  });
});
