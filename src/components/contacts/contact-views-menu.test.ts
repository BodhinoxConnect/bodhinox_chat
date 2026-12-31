import { expect, it } from 'vitest';

import type { ContactView } from '@/lib/contacts/views';
import { contactViewKey } from './contact-views-menu';

const view: ContactView = { filters: { tagIds: ['a', 'b'], channel: 'whatsapp' }, sort: { key: 'name', dir: 'asc' }, columns: ['tags', 'city'], layout: 'table' };

it('calls a view edited when the table shows something else, not for the order of its tags or an empty filter', () => {
  const key = contactViewKey(view);
  expect(contactViewKey({ ...view, filters: { channel: 'whatsapp', tagIds: ['b', 'a'], subscribedOnly: false } })).toBe(key);
  const others: ContactView[] = [
    { ...view, filters: { ...view.filters, tagIds: ['a'] } }, { ...view, filters: { ...view.filters, ownerId: 'none' } },
    { ...view, filters: { ...view.filters, consent: 'opted_in' } }, { ...view, filters: { ...view.filters, lead: 'hot' } },
    { ...view, filters: { ...view.filters, subscribedOnly: true } }, { ...view, filters: { segmentId: 'a', channel: 'whatsapp' } },
    { ...view, filters: { listId: 'a', channel: 'whatsapp' } }, { ...view, sort: { key: 'name', dir: 'desc' } },
    { ...view, columns: ['tags'] }, { ...view, layout: 'list' },
  ];
  expect(new Set([key, ...others.map(contactViewKey)]).size).toBe(others.length + 1);
});
