import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { toPageOptions } from './use-messenger-pages';

it('names a Page, by its Facebook id without a name; no answer is no Pages', () => {
  expect(toPageOptions({ pages: [{ id: 'a', pageId: '100', name: 'Shop', status: 'active' }, { id: 'b', pageId: '200', name: null, status: 'disconnected' }] }))
    .toEqual([{ id: 'a', label: 'Shop', status: 'active' }, { id: 'b', label: '200', status: 'disconnected' }]);
  for (const junk of [null, {}, { pages: 'x' }]) expect(toPageOptions(junk)).toEqual([]);
});
