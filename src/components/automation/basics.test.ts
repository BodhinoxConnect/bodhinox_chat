import { describe, expect, it } from 'vitest';
import { automationItems, type FlowRow, type RuleRow } from './automation-items';
import { BASIC_TRIGGER, basicItem, isTriggerBasic } from './basics';

const flow = (over: Partial<FlowRow>): FlowRow => ({
  id: 'f', user_id: 'u', name: 'F', description: null, status: 'draft', trigger_type: 'default_reply',
  trigger_config: { frequency: 'once_per_24h' }, execution_count: 0, last_executed_at: null, channel_scope: 'whatsapp',
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', ...over,
});
const rule = (over: Partial<RuleRow>): RuleRow => ({
  id: 'r', user_id: 'u', name: 'R', trigger_type: 'first_inbound_message', channel: 'whatsapp', is_active: false,
  execution_count: 0, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', ...over,
});

describe('basicItem', () => {
  it('prefers a live automation, then the newest', () => {
    const items = automationItems([
      flow({ id: 'old-live', status: 'active', updated_at: '2026-01-01T00:00:00Z' }),
      flow({ id: 'new-draft', updated_at: '2026-05-01T00:00:00Z' }),
    ], [], []);
    expect(basicItem(items, BASIC_TRIGGER.defaultReply, 'whatsapp')?.id).toBe('old-live');
    expect(basicItem(automationItems([flow({ id: 'a' }), flow({ id: 'b', updated_at: '2026-06-01T00:00:00Z' })], [], []), 'default_reply', 'whatsapp')?.id).toBe('b');
  });

  it('counts rules with the same trigger, and a legacy flow on both channels', () => {
    expect(basicItem(automationItems([], [rule({})], []), BASIC_TRIGGER.welcome, 'whatsapp')?.key).toBe('rule:r');
    expect(basicItem(automationItems([flow({ channel_scope: 'any' })], [], []), 'default_reply', 'whatsapp')?.id).toBe('f');
  });

  it('skips archived ones, other channels and other triggers', () => {
    expect(basicItem(automationItems([flow({ status: 'archived' })], [], []), 'default_reply', 'whatsapp')).toBeNull();
    expect(basicItem(automationItems([flow({ channel_scope: 'instagram' })], [], []), 'default_reply', 'whatsapp')).toBeNull();
    expect(basicItem(automationItems([flow({})], [], []), BASIC_TRIGGER.offHours, 'whatsapp')).toBeNull();
  });

  it('knows which basics an automation answers', () => {
    expect(isTriggerBasic('welcome')).toBe(true);
    expect(isTriggerBasic('iceBreakers')).toBe(false);
    expect(isTriggerBasic('optOut')).toBe(false);
  });
});
