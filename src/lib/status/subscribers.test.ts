import { describe, expect, it } from 'vitest';
import { mailboxKey, parseSubscribeInput } from './subscribers';

describe('subscribe input', () => {
  it('normalizes the address and the language', () => {
    expect(parseSubscribeInput({ email: ' Ana@Example.Test ', locale: 'es' })).toEqual({ email: 'ana@example.test', locale: 'es', trap: false });
    expect(parseSubscribeInput({ email: 'a@example.test', locale: '../en', website: 'x' })).toEqual({ email: 'a@example.test', locale: 'en', trap: true });
  });
  it('refuses what cannot be one address', () => {
    for (const email of ['', 'a', 'a@b', 'a b@example.test', 'a@example.test,b@example.test', 'a@example.test\nbcc: b@example.test', '<a@example.test>', `${'a'.repeat(250)}@example.test`, 7, null])
      expect(parseSubscribeInput({ email }), String(email)).toBeNull();
    expect(parseSubscribeInput(null)).toBeNull();
  });
  it('counts every spelling of one inbox together', () => {
    for (const email of ['ana.b@gmail.com', 'a.n.a.b+1@gmail.com', 'anab+xyz@googlemail.com']) expect(mailboxKey(email)).toBe('anab@gmail.com');
    expect(mailboxKey('ana.b+1@example.test')).toBe('ana.b@example.test');
  });
});
