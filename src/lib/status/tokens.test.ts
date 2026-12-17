import { describe, expect, it } from 'vitest';
import { confirmToken, CONFIRM_TTL_MS, readConfirmToken, readUnsubscribeToken, unsubscribeToken } from './tokens';

const ID = '44444444-4444-4444-8444-444444444444', OTHER = '55555555-5555-4555-8555-555555555555';

describe('status email tokens', () => {
  it('round trips; a confirm token ends after 48 hours', () => {
    const now = 1_800_000_000_000, token = confirmToken(ID, now);
    expect(readConfirmToken(token, now)).toBe(ID);
    expect(readConfirmToken(token, now + CONFIRM_TTL_MS - 1000)).toBe(ID);
    expect(readConfirmToken(token, now + CONFIRM_TTL_MS)).toBeNull();
    expect(readUnsubscribeToken(unsubscribeToken(ID))).toBe(ID);
  });
  it('never accepts one kind as the other, even rebuilt in its shape', () => {
    const confirm = confirmToken(ID), unsubscribe = unsubscribeToken(ID);
    expect(readUnsubscribeToken(confirm)).toBeNull();
    expect(readConfirmToken(unsubscribe)).toBeNull();
    const [id, expiry, signature] = confirm.split('.');
    expect(readUnsubscribeToken(`${id}.${signature}`)).toBeNull();
    expect(readConfirmToken(`${id}.${expiry}.${unsubscribe.split('.')[1]}`)).toBeNull();
  });
  it('refuses a changed id, expiry or signature and anything that is not a token', () => {
    const [id, expiry, signature] = confirmToken(ID).split('.');
    expect(readConfirmToken(`${OTHER}.${expiry}.${signature}`)).toBeNull();
    expect(readConfirmToken(`${id}.${Number(expiry) + 1}.${signature}`)).toBeNull();
    expect(readConfirmToken(`${id}.${expiry}.${'A'.repeat(43)}`)).toBeNull();
    expect(readUnsubscribeToken(unsubscribeToken(ID).replace(ID, OTHER))).toBeNull();
    for (const bad of [null, undefined, 7, [unsubscribeToken(ID)], '', 'x'.repeat(5000), `${unsubscribeToken(ID)}x`]) {
      expect(readUnsubscribeToken(bad)).toBeNull();
      expect(readConfirmToken(bad)).toBeNull();
    }
  });
});
