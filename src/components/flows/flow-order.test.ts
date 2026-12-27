// A06 (135): the maths of the "Which flow answers first" window.
import { describe, expect, it } from 'vitest';

import { ORDER_KINDS, orderKind } from '@/lib/flows/flow-triggers';
import type { LiveFlow } from '@/lib/flows/settings';
import { byPrecedence } from '@/lib/flows/triggers';
import type { FlowTriggerConfig } from '@/lib/flows/types';
import { orderGroups, orderToSave, placeGroup, wholeOrder } from './flow-order';

const flow = (id: string, kinds: LiveFlow['kinds'] = ['keyword'], channel: LiveFlow['channel'] = 'whatsapp'): LiveFlow => ({ id, name: id, channel, kinds, draft_differs: false });
const live = [flow('a'), flow('b'), flow('c'), flow('i', ['ig_comment'], 'instagram'), flow('d', ['default_reply', 'keyword'], 'any'), flow('w', ['keyword'], 'webchat'), flow('m', ['keyword'], 'messenger')];
const ids = (order: string[], channel: 'whatsapp' | 'instagram' | 'webchat' | 'messenger' = 'whatsapp') =>
  orderGroups(order, live, channel).map((group) => [group.kind, group.flows.map((f) => f.id).join('')]);

describe('flow order', () => {
  it('lists the stored flows first, then the others oldest first, by channel and kind of start', () => {
    const order = wholeOrder(['c', 'gone', 'i'], live);
    expect(order).toEqual(['c', 'gone', 'i', 'a', 'b', 'd', 'w', 'm']);
    expect(ids(order)).toEqual([['keyword', 'cabd'], ['default_reply', 'd']]);
    expect(ids(order, 'instagram')).toEqual([['ig_comment', 'i'], ['keyword', 'd'], ['default_reply', 'd']]);
    expect(ids(order, 'webchat')).toEqual([['keyword', 'w']]);
    expect(ids(order, 'messenger')).toEqual([['keyword', 'm']]);
  });

  it('moves the flows of one group only; every other id keeps its place', () => {
    expect(placeGroup(['c', 'gone', 'i', 'a', 'b'], ['a', 'c', 'b'])).toEqual(['a', 'gone', 'i', 'c', 'b']);
    // Not the same flows twice, or a flow that is not in the list: nothing moves.
    expect(placeGroup(['a', 'b'], ['a', 'a'])).toEqual(['a', 'b']);
    expect(placeGroup(['a', 'b'], ['a', 'x'])).toEqual(['a', 'b']);
  });

  it('saves no more than it must, and never drops an id it does not know', () => {
    const order = (stored: string[]) => orderToSave(wholeOrder(stored, live), live);
    expect(order([])).toEqual([]);
    expect(order(['b'])).toEqual(['b']);
    expect(order(['b', 'other-screen'])).toEqual(['b', 'other-screen']);
    // Whatever is left out stands the same again when the list is read back.
    for (const whole of [['b', 'a', 'c', 'i', 'd', 'w', 'm'], ['m', 'w', 'd', 'i', 'c', 'b', 'a'], ['a', 'c', 'x', 'b', 'i', 'd', 'w', 'm']]) {
      expect(wholeOrder(orderToSave(whole, live), live)).toEqual(whole);
    }
  });

  it('names the kinds in the order the engine asks them', () => {
    const chat = ORDER_KINDS.filter((kind) => kind !== 'ig_comment' && kind !== 'ig_live_comment');
    const asked = byPrecedence([...chat].reverse().map((trigger_type) => ({ trigger_type, created_at: '', status: 'active' as const })));
    expect(asked.map((f) => f.trigger_type)).toEqual(chat);
    // An unknown kind would share the last place: every kind here is one the engine ranks.
    expect(byPrecedence([{ trigger_type: 'manual' as const, created_at: '', status: 'active' as const }, ...asked])[0].trigger_type).toBe(chat[0]);
  });

  it('counts a template button and a tap as one kind, and gives no order to meanings, tags and events', () => {
    const kind = (trigger_type: string, config = {}) => orderKind({ trigger_type, config } as FlowTriggerConfig);
    expect([kind('template_reply'), kind('button_reply'), kind('keyword')]).toEqual(['button_reply', 'button_reply', 'keyword']);
    expect([kind('keyword', { match_type: 'intent' }), kind('tag_added'), kind('manual'), kind('contact_date'), kind('order_paid')]).toEqual([null, null, null, null, null]);
  });
});
