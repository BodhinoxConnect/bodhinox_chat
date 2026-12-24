import { describe, expect, it } from 'vitest';
import { MAX_RANGE_DAYS, NODE_KEY, parseStatsRange } from './node-metrics';

const NOW = new Date('2026-12-08T12:00:00.000Z');
const range = (query: string) => parseStatsRange(new URLSearchParams(query), NOW);

describe('parseStatsRange', () => {
  it('defaults to the last 30 days ending now', () => {
    expect(range('')).toEqual({ from: new Date('2026-11-08T12:00:00.000Z'), to: NOW });
  });

  it('takes ISO dates and date-times', () => {
    expect(range('from=2026-11-01&to=2026-12-01')).toEqual({
      from: new Date('2026-11-01T00:00:00.000Z'), to: new Date('2026-12-01T00:00:00.000Z') });
    expect(range('from=2026-11-01T05:30:00%2B05:30&to=2026-11-02T00:00:00Z')?.from.toISOString()).toBe('2026-11-01T00:00:00.000Z');
    // Only one end given: the other is derived.
    expect(range('to=2026-12-01')?.from.toISOString()).toBe('2026-11-01T00:00:00.000Z');
  });

  it('refuses free text, an unordered range and one longer than the cap', () => {
    expect(range('from=last%20week')).toBeNull();
    expect(range('from=2026-13-45')).toBeNull();
    expect(range('from=2026-12-01&to=2026-12-01')).toBeNull();
    expect(range('from=2026-12-02&to=2026-12-01')).toBeNull();
    expect(range(`from=2026-01-01&to=2026-12-01`)).toBeNull();
    expect(range('from=2026-09-02&to=2026-12-01')).not.toBeNull();
    expect(MAX_RANGE_DAYS).toBe(90);
  });
});

describe('NODE_KEY', () => {
  it('accepts builder keys and refuses anything else', () => {
    expect(NODE_KEY.test('msg_1')).toBe(true);
    expect(NODE_KEY.test('ask-day')).toBe(true);
    expect(NODE_KEY.test('')).toBe(false);
    expect(NODE_KEY.test('a b')).toBe(false);
    expect(NODE_KEY.test("x'--")).toBe(false);
    expect(NODE_KEY.test('x'.repeat(101))).toBe(false);
  });
});
