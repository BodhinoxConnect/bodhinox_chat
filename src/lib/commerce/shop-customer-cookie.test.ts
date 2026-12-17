import { expect, it } from 'vitest';
import { customerCookieOptions } from './shop-customer-cookie';

it('scopes the buyer cookie to the shop: its folder on the app address, everything on its own address (v1.4-f)', () => {
  expect(customerCookieOptions('ayur')).toMatchObject({ path: '/s/ayur', httpOnly: true, sameSite: 'lax' });
  expect(customerCookieOptions('ayur', 0, false).path).toBe('/s/ayur');
  expect(customerCookieOptions('ayur', 0, true)).toMatchObject({ path: '/', maxAge: 0, httpOnly: true, sameSite: 'lax' });
});
