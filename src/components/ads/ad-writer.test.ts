import { describe, expect, it } from 'vitest';

import { askedValues } from './ad-writer';

describe('askedValues', () => {
  const last = { business: 'kurtas', offer: 'a special festival offer', people: 'women in Jaipur', website: 'https://old.example' };

  it('starts clean for a question Khaga answers at once', () => {
    expect(askedValues(last, { business: 'silver rings', write: true })).toEqual({ business: 'silver rings', offer: '', people: '', website: '' });
  });

  it('keeps what is typed when only an idea is picked', () => {
    expect(askedValues(last, { business: '', offer: 'free delivery' })).toEqual({ ...last, offer: 'free delivery' });
  });
});
