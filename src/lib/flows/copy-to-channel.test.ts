import { describe, expect, it } from 'vitest';
import { channelCopyNotice } from './copy-notice';
import { copyIssues, triggersForChannel } from './copy-to-channel';

describe('copy a product step to Instagram (backlog 304)', () => {
  const copy = { trigger_type: 'keyword' as const, extra_triggers: [], dropped: [] };
  const nodes = [{ node_key: 'card', node_type: 'send_product', config: { product_retailer_id: 'SKU-1', body_text: 'Look', footer_text: 'Bye' } }];

  it('warns that the texts are not sent and the product is chosen again, without stopping the copy', () => {
    const issues = copyIssues('instagram', copy, nodes, { productCards: true });
    expect(issues).toEqual([expect.objectContaining({ severity: 'warning', node_key: 'card', message: expect.stringContaining('choose the product again') })]);
    expect(channelCopyNotice(issues, [])).toEqual({ dropped: [], blocking: 0, product: true });
  });
  it('with the switch off the step is refused as before, and a copy to WhatsApp says nothing', () => {
    expect(copyIssues('instagram', copy, nodes)).toEqual([expect.objectContaining({ severity: 'error' })]);
    expect(copyIssues('whatsapp', copy, nodes, { productCards: true })).toEqual([]);
  });
});

describe('copy an order flow to Instagram (backlog 339)', () => {
  const source = { trigger_type: 'order_paid', trigger_config: { source: 'manual' }, extra_triggers: [] } as unknown as Parameters<typeof triggersForChannel>[0];

  it('keeps the trigger and its filter only while the switch is on', () => {
    expect(triggersForChannel(source, 'instagram')).toMatchObject({ trigger_type: 'manual', dropped: ['order_paid'] });
    const kept = triggersForChannel(source, 'instagram', { instagramOrders: true });
    expect(kept).toMatchObject({ trigger_type: 'order_paid', trigger_config: { source: 'manual' }, dropped: [] });
    expect(copyIssues('instagram', kept, [], { instagramOrders: true })).toEqual([]);
    expect(copyIssues('instagram', kept, [])).toEqual([expect.objectContaining({ severity: 'error', field: 'trigger_type' })]);
  });
});
