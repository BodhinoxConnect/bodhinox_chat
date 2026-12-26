// ca3-a: what a call costs. The price of 600 paise is invented.
import { describe, expect, it } from 'vitest';
import { affordableSeconds, callPaise } from './price';

const PRICES = [1, 7, 59, 60, 61, 599, 600, 601, 100_000];

describe('callPaise', () => {
  it('rounds down to a whole paisa, once per call', () => {
    expect([1, 6, 59, 60, 61, 125, 900].map((seconds) => callPaise(seconds, 600))).toEqual([10, 60, 590, 600, 610, 1_250, 9_000]);
    expect([0, 1, 59, 60, 61].map((seconds) => callPaise(seconds, 61))).toEqual([0, 1, 59, 61, 62]);
    expect(callPaise(59, 1)).toBe(0);
  });
  it('is exactly what the database takes, seconds * price / 60 in whole numbers, for every length and price', () => {
    for (const price of PRICES) for (let seconds = 0; seconds <= 900; seconds += 1)
      expect(BigInt(callPaise(seconds, price))).toBe((BigInt(seconds) * BigInt(price)) / BigInt(60));
  });
  it('a shorter call never costs more than what was held for the longest', () => {
    for (const price of PRICES) for (let seconds = 1; seconds <= 900; seconds += 1)
      expect(callPaise(seconds - 1, price)).toBeLessThanOrEqual(callPaise(seconds, price));
  });
});

describe('affordableSeconds', () => {
  it('never gives a call that costs more than the money, and one second more would take all of it', () => {
    for (const price of PRICES) for (const paise of [0, 1, 99, 100, 1_199, 1_200, 1_201, 98_765, 1_000_000_000_000]) {
      const seconds = affordableSeconds(paise, price);
      expect((BigInt(seconds) * BigInt(price)) / BigInt(60) <= BigInt(paise), `${paise} at ${price}`).toBe(true);
      expect((BigInt(seconds) + BigInt(1)) * BigInt(price) / BigInt(60) >= BigInt(paise), `${paise} at ${price}`).toBe(true);
    }
  });
  it('is below zero when less than nothing is left', () => {
    expect(affordableSeconds(-1, 600)).toBeLessThan(0);
  });
});
