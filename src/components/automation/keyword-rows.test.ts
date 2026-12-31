// Automation › Keywords: one row per word, and a clash only between live automations that would
// both start from the same message (same channel, same place, same word). The clash is advisory.
import { describe, expect, it } from 'vitest';
import { automationItems, type FlowRow, type RuleRow } from './automation-items';
import { keywordRows } from './keyword-rows';

const flow = (over: Partial<FlowRow>): FlowRow => ({
  id: 'f', user_id: 'u', name: 'F', description: null, status: 'active', trigger_type: 'keyword',
  trigger_config: { keywords: ['price'], match_type: 'contains' }, execution_count: 0, last_executed_at: null, channel_scope: 'whatsapp',
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', ...over,
});
const rule = (over: Partial<RuleRow>): RuleRow => ({
  id: 'r', user_id: 'u', name: 'R', trigger_type: 'keyword_match', trigger_config: { keywords: ['Price'], match_type: 'word' },
  channel: 'whatsapp', is_active: true, execution_count: 0, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', ...over,
});
const rows = (flows: FlowRow[], rules: RuleRow[] = []) => keywordRows(automationItems(flows, rules, []));

describe('keywordRows', () => {
  it('lists a flow and a rule word, and marks two live ones on the same channel as a clash (any case)', () => {
    const list = rows([flow({})], [rule({})]);
    expect(list.map((r) => [r.keyword, r.match, r.place, r.channel])).toEqual([
      ['price', 'contains', 'dm', 'whatsapp'],
      ['Price', 'word', 'dm', 'whatsapp'],
    ]);
    expect(list.every((r) => r.clashes.length === 1)).toBe(true);
    expect(list[0].clashes[0].key).toBe('rule:r');
  });

  it('does not clash with a draft, another channel or another place', () => {
    expect(rows([flow({}), flow({ id: 'g', status: 'draft' })]).every((r) => r.clashes.length === 0)).toBe(true);
    expect(rows([flow({}), flow({ id: 'g', channel_scope: 'instagram' })]).every((r) => r.clashes.length === 0)).toBe(true);
    const comment = flow({ id: 'g', channel_scope: 'instagram', trigger_type: 'ig_comment', trigger_config: { include_keywords: ['price'] } });
    const dm = flow({ channel_scope: 'instagram' });
    const list = rows([dm, comment]);
    expect(list.map((r) => r.place).sort()).toEqual(['comment', 'dm']);
    expect(list.every((r) => r.clashes.length === 0)).toBe(true);
  });

  it('lists an excluded comment word without a clash', () => {
    const a = flow({ id: 'a', channel_scope: 'instagram', trigger_type: 'ig_comment', trigger_config: { include_keywords: ['link'], exclude_keywords: ['spam'] } });
    const b = flow({ id: 'b', channel_scope: 'instagram', trigger_type: 'ig_comment', trigger_config: { exclude_keywords: ['spam'] } });
    const spam = rows([a, b]).filter((r) => r.keyword === 'spam');
    expect(spam).toHaveLength(2);
    expect(spam.every((r) => r.match === 'exclude' && r.clashes.length === 0)).toBe(true);
  });

  it('says how a comment word matches, and lists a second list without a clash (v3.3-a)', () => {
    const comment = (id: string, trigger_config: Record<string, unknown>) => flow({ id, channel_scope: 'instagram', trigger_type: 'ig_comment', trigger_config });
    const list = rows([comment('a', { include_keywords: ['price'], include_mode: 'word', include_keywords_2: ['blue'] }),
      comment('b', { include_keywords: ['blue'], include_mode: 'starts_with' })]);
    expect(list.map((r) => [r.item.id, r.keyword, r.match, r.clashes.length])).toEqual([
      ['a', 'blue', 'also', 0], ['b', 'blue', 'starts_with', 0], ['a', 'price', 'word', 0]]);
    // Without a first list the second one is what starts it.
    expect(rows([comment('a', { include_keywords_2: ['blue'], include_mode: 'starts_with' })]).map((r) => r.match)).toEqual(['word']);
  });

  it('skips regex and intent triggers, archived flows and rules without words', () => {
    expect(rows([flow({ trigger_config: { keywords: ['^p'], match_type: 'regex' } })])).toEqual([]);
    expect(rows([flow({ trigger_config: { keywords: ['buy'], match_type: 'intent' } })])).toEqual([]);
    expect(rows([flow({ status: 'archived' })])).toEqual([]);
    expect(rows([], [rule({ trigger_type: 'first_inbound_message', trigger_config: {} })])).toEqual([]);
  });

  it('lists a legacy flow on both channels once per channel, each clashing only on its own channel', () => {
    const list = rows([flow({ channel_scope: 'any' }), flow({ id: 'g', channel_scope: 'instagram' })]);
    const any = list.filter((r) => r.item.key === 'flow:f');
    expect(any.map((r) => r.channel).sort()).toEqual(['instagram', 'whatsapp']);
    expect(any.find((r) => r.channel === 'instagram')!.clashes.map((c) => c.key)).toEqual(['flow:g']);
    expect(any.find((r) => r.channel === 'whatsapp')!.clashes).toEqual([]);
  });
});
