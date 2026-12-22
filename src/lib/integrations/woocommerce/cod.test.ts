import { describe, expect, it } from 'vitest';

import { codReference } from '@/lib/commerce/cart-followup-jobs';
import { codTemplateButtons, parseWooCodSettings, wooCodConfirmEnabled } from './cod';

describe('WooCommerce cash on delivery confirmation (v1.4-d)', () => {
  it('is on only with both variables exactly true', () => {
    const both = { WOOCOMMERCE_COD_CONFIRM_ENABLED: 'true', EXTERNAL_ORDERS_ENABLED: 'true' };
    expect(wooCodConfirmEnabled(both)).toBe(true);
    for (const over of [{ WOOCOMMERCE_COD_CONFIRM_ENABLED: undefined }, { WOOCOMMERCE_COD_CONFIRM_ENABLED: '1' }, { EXTERNAL_ORDERS_ENABLED: 'TRUE' }, { EXTERNAL_ORDERS_ENABLED: '' }])
      expect(wooCodConfirmEnabled({ ...both, ...over })).toBe(false);
  });

  it('reads only complete, known settings', () => {
    for (const declinedStatus of [null, 'on-hold', 'cancelled']) expect(parseWooCodSettings({ enabled: true, declinedStatus })).toEqual({ enabled: true, declinedStatus, onHold: false });
    expect(parseWooCodSettings({ enabled: true, declinedStatus: null, onHold: true })).toEqual({ enabled: true, declinedStatus: null, onHold: true });
    for (const onHold of [null, 'true', 1]) expect(parseWooCodSettings({ enabled: true, declinedStatus: null, onHold })).toBeNull();
    for (const bad of [null, [], 'x', {}, { enabled: 'true', declinedStatus: null }, { enabled: true }, { enabled: true, declinedStatus: 'completed' }, { enabled: true, declinedStatus: '' }])
      expect(parseWooCodSettings(bad)).toBeNull();
  });

  it('finds the two answers of a template, by their place among all buttons', () => {
    const reply = (text: string) => ({ type: 'QUICK_REPLY', text }), url = { type: 'URL', text: 'Shop' }, phone = { type: 'PHONE_NUMBER', text: 'Call' };
    expect(codTemplateButtons([reply('Yes'), reply('No')])).toEqual({ yes: 0, no: 1 });
    expect(codTemplateButtons([url, reply('Yes'), phone, reply('No')])).toEqual({ yes: 1, no: 3 });
    for (const buttons of [null, undefined, [], [url], [reply('Yes')], [reply('Yes'), reply('No'), reply('Later')], [reply('Yes'), reply('Stop')], [reply('unsubscribe'), reply('No')]])
      expect(codTemplateButtons(buttons)).toBeNull();
  });

  it('names a store order by the store’s number and never by the store id; shop orders are unchanged', () => {
    const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301', store = '11111111-1111-4111-8111-111111111111';
    expect(codReference({ id, source: 'woocommerce', external_id: `${store}:77`, external_number: 'S-1001' })).toBe('#S-1001');
    expect(codReference({ id, source: 'woocommerce', external_id: `${store}:77`, external_number: null })).toBe('#77');
    expect(codReference({ id, source: 'web', external_id: null, external_number: null })).toBe('3F2504E0');
    expect(codReference({ id, source: 'web', external_id: 'A1', external_number: null })).toBe('#A1');
  });
});
