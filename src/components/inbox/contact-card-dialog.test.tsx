import { expect, it } from 'vitest';

import { readCardForm } from './contact-card-dialog';

const form = (patch: Partial<Parameters<typeof readCardForm>[0]>) => readCardForm({ name: '', phone: '', company: '', email: '', ...patch });

it('reads a typed card (A02, 244), or names the field to correct', () => {
  expect(form({ name: ' Asha ', phone: '+91 98765 43210', company: 'Shop' })).toEqual({
    request: { name: 'Asha', phone: '+91 98765 43210', company: 'Shop' },
    card: { name: 'Asha', company: 'Shop', phones: [{ phone: '+919876543210' }] },
  });
  expect(form({ name: 'Asha', email: 'a@b.example' })).toMatchObject({ request: { name: 'Asha', email: 'a@b.example' }, card: { phones: [], emails: ['a@b.example'] } });
  expect(form({ phone: '+919876543210' })).toEqual({ field: 'name' });
  expect(form({ name: 'Asha' })).toEqual({ field: 'phone', missing: true });
  expect(form({ name: 'Asha', phone: '98765 43210' })).toEqual({ field: 'phone' });
  expect(form({ name: 'Asha', phone: '+919876543210', email: 'no' })).toEqual({ field: 'email' });
});
