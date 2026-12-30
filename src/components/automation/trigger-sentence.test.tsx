import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { automationItems, ruleItem, sequenceItem, type FlowRow, type RuleRow } from './automation-items';
import { itemSentences, triggerSentence, TriggerSentence, type Sentence } from './trigger-sentence';

const flow = (over: Partial<FlowRow> = {}): FlowRow => ({
  id: 'f1', user_id: 'u1', name: 'Menu', description: null, status: 'active', trigger_type: 'keyword',
  trigger_config: { keywords: ['price', 'menu'] }, execution_count: 0, last_executed_at: null, channel_scope: 'whatsapp',
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', ...over,
});

const render = (sentence: Sentence) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en}><TriggerSentence sentence={sentence} /></NextIntlClientProvider>,
);

describe('triggerSentence', () => {
  it('writes a keyword trigger as a sentence with its words as chips', () => {
    expect(triggerSentence('keyword', { keywords: ['price', ' ', 'menu'] })).toEqual({ when: 'keyword', type: 'keyword', chips: [{ text: 'price' }, { text: 'menu' }], words: [] });
    expect(triggerSentence('keyword', { keywords: ['stop'], match_type: 'not_contains' }).when).toBe('keywordNot');
    expect(triggerSentence('keyword', { keywords: [], match_type: 'regex' }).when).toBe('regex');
    expect(triggerSentence('keyword', {}).when).toBe('keywordNone');
    // A rule's keyword trigger reads the same.
    expect(triggerSentence('keyword_match', { keywords: ['hours'] }).chips).toEqual([{ text: 'hours' }]);
  });

  it('names the posts and the words of a comment trigger', () => {
    expect(triggerSentence('ig_comment', { post_scope: 'any', include_keywords: ['link'] })).toMatchObject({ chips: [{ key: 'anyPost' }], words: ['link'] });
    expect(triggerSentence('ig_comment', { post_scope: 'next' }).chips).toEqual([{ key: 'nextPost' }]);
    expect(triggerSentence('ig_comment', { post_scope: 'ad', any_ad: true }).chips).toEqual([{ key: 'anyAd' }]);
    expect(triggerSentence('ig_comment', { post_scope: 'specific', media_ids: ['1', '2'] }).chips).toEqual([{ key: 'posts', count: 2 }]);
    // left-c: a shared post, any or chosen.
    expect(triggerSentence('ig_shared_post', { media_ids: ['1', '2'] })).toMatchObject({ when: 'igSharedPost', chips: [{ key: 'posts', count: 2 }] });
    expect(triggerSentence('ig_shared_post', {}).chips).toEqual([]);
  });

  it('falls back to the type label for triggers without a sentence', () => {
    expect(triggerSentence('order_paid', {})).toMatchObject({ when: null, type: 'order_paid' });
    expect(triggerSentence('new_contact_created', null).when).toBe('contactCreated');
  });

  it('gives each kind of row its sentences', () => {
    const [item] = automationItems([flow()], [], []);
    expect(itemSentences(item)).toHaveLength(1);
    const rule: RuleRow = { id: 'r', user_id: 'u', name: 'R', trigger_type: 'tag_added', is_active: true, execution_count: 0, created_at: '', updated_at: '' };
    expect(itemSentences(ruleItem(rule))[0].when).toBe('tagAdded');
    expect(itemSentences(sequenceItem({ id: 's', name: 'S', status: 'active', subscribers: 1, messages: 3, created_at: '', updated_at: '' }))[0])
      .toMatchObject({ when: 'sequence', chips: [{ key: 'messages', count: 3 }] });
  });
});

describe('TriggerSentence', () => {
  it('shows the sentence, up to three chips and how many more', () => {
    const html = render(triggerSentence('keyword', { keywords: ['a', 'b', 'c', 'd', 'e'] }));
    expect(html).toContain('Message contains');
    expect(html).toContain('>c<');
    expect(html).not.toContain('>d<');
    expect(html).toContain('+2');
  });

  it('puts "with" before a comment trigger\'s words', () => {
    const html = render(triggerSentence('ig_comment', { post_scope: 'any', include_keywords: ['link'] }));
    expect(html).toMatch(/Someone comments on.*any post.*with.*link/);
  });

  it('shows that a comment needs a word of a second list too, also when the rest is folded', () => {
    const both = triggerSentence('ig_comment', { post_scope: 'any', include_keywords: ['price', 'cost'], include_keywords_2: ['blue', 'red'] });
    expect(both).toMatchObject({ words: ['price', 'cost'], also: ['blue', 'red'] });
    const html = render(both);
    expect(html).toMatch(/with.*>price<.*&amp;.*>blue<.*\+2/);
    expect(html).toContain('title="Someone comments on any post price cost &amp; blue red"');
    // Without a first list the second one starts the flow alone.
    expect(triggerSentence('ig_comment', { include_keywords: [], include_keywords_2: ['blue'] })).toEqual({ when: 'igComment', type: 'ig_comment', chips: [{ key: 'anyPost' }], words: ['blue'] });
  });

  it('uses the short trigger label when there is no sentence', () => {
    expect(render(triggerSentence('order_paid', {}))).toContain('Order paid');
  });
});
