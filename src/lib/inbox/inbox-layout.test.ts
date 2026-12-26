import { describe, expect, it } from 'vitest';
import { cardOrder, LAYOUT_CARDS, parseInboxLayout } from './inbox-layout';

const VIEW = 'AAAAAAAA-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const STANDARD = { hidden_sections: [], card_order: [], start: 'default', start_view_id: null, shortcuts: false };

describe('parseInboxLayout', () => {
  it('fills in what is missing and ignores unknown sections, cards and keys', () => {
    expect(parseInboxLayout({})).toEqual(STANDARD);
    expect(parseInboxLayout({ hidden_sections: ['tags', 'folders', 4, 'tags'], card_order: ['crm', 'x', 'crm', null], extra: 1 }))
      .toEqual({ ...STANDARD, hidden_sections: ['tags'], card_order: ['crm'] });
  });
  it('keeps the view only when the inbox opens on one', () => {
    expect(parseInboxLayout({ start: 'view', start_view_id: VIEW })).toMatchObject({ start: 'view', start_view_id: VIEW.toLowerCase() });
    expect(parseInboxLayout({ start: 'all', start_view_id: VIEW })).toMatchObject({ start: 'all', start_view_id: null });
  });
  it.each([null, 'x', [], 1, { hidden_sections: 'tags' }, { card_order: {} }, { start: 'spam' }, { start: 'view' }, { start: 'view', start_view_id: 'x' }, { shortcuts: 'on' }])(
    'is no layout: %j', (value) => expect(parseInboxLayout(value)).toBeNull());
});

it('puts cards the member never placed at the end, in the standard order', () => {
  expect(cardOrder(null)).toEqual([...LAYOUT_CARDS]);
  const order = cardOrder(parseInboxLayout({ card_order: ['crm', 'notes'] }));
  expect(order.slice(0, 4)).toEqual(['crm', 'notes', 'tags', 'details']);
  expect([...order].sort()).toEqual([...LAYOUT_CARDS].sort());
});
