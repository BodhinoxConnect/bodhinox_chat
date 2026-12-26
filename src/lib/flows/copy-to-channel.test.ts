import { describe, expect, it } from 'vitest';
import { copyIssues, triggersForChannel } from './copy-to-channel';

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
