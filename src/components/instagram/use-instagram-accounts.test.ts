import { expect, it } from 'vitest';
import { toAccountOptions } from './use-instagram-accounts';

it('lists every account (disconnected included) with an @label, and nothing while Instagram is off', () => {
  const body = {
    enabled: true,
    accounts: [
      { id: 'a1', username: 'shop', name: 'Shop', igUserId: '1', status: 'connected', connectionKind: 'unified', accessToken: 'never-used', accessible: true },
      { id: 'a2', username: null, name: 'Studio', igUserId: '2', status: 'disconnected', accessible: false },
    ],
  };
  expect(toAccountOptions(body)).toEqual([
    { id: 'a1', username: 'shop', status: 'connected', label: '@shop', connectionKind: 'unified' },
    { id: 'a2', username: null, status: 'disconnected', label: 'Studio', accessible: false },
  ]);
  expect(toAccountOptions({ enabled: false, accounts: [] })).toEqual([]);
  expect(toAccountOptions(null)).toEqual([]);
});
