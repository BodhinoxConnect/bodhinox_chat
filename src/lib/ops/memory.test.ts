import { describe, expect, it } from 'vitest';
import { memoryDegradedPct, memoryLimitBytes, memorySnapshot } from './memory';

const MB = 1024 * 1024;
const deps = (rssMb: number, heapUsedMb: number, heapLimitMb: number) =>
  ({ usage: () => ({ rss: rssMb * MB, heapUsed: heapUsedMb * MB }), heapLimit: () => heapLimitMb * MB });

describe('[v1.1-b] memory snapshot', () => {
  it('pct is the larger of the heap and rss ratios', () => {
    expect(memorySnapshot({ MEMORY_LIMIT_MB: '1000' }, deps(900, 100, 1000))).toEqual({ rssMb: 900, heapUsedMb: 100, heapLimitMb: 1000, limitMb: 1000, pct: 90 });
    expect(memorySnapshot({ MEMORY_LIMIT_MB: '1000' }, deps(100, 800, 1000)).pct).toBe(80);
  });
  it('MEMORY_LIMIT_MB overrides constrainedMemory; out of range is ignored', () => {
    expect(memoryLimitBytes({ MEMORY_LIMIT_MB: '512' })).toBe(512 * MB);
    const fallback = memoryLimitBytes({});
    for (const bad of ['10', '9999999', 'abc', '-5']) expect(memoryLimitBytes({ MEMORY_LIMIT_MB: bad })).toBe(fallback);
  });
  it('an unconstrained host uses the heap ratio only', () => {
    const original = process.constrainedMemory;
    for (const value of [0, 2 ** 50]) {
      process.constrainedMemory = () => value;
      try {
        expect(memoryLimitBytes({})).toBeNull();
        expect(memorySnapshot({}, deps(5000, 250, 1000))).toMatchObject({ limitMb: null, pct: 25 });
      } finally { process.constrainedMemory = original; }
    }
  });
  it('MEMORY_DEGRADED_PCT: default 85, valid 50..99', () => {
    expect(memoryDegradedPct({})).toBe(85);
    expect(memoryDegradedPct({ MEMORY_DEGRADED_PCT: '70' })).toBe(70);
    for (const bad of ['49', '100', 'x', '7.5', '']) expect(memoryDegradedPct({ MEMORY_DEGRADED_PCT: bad })).toBe(85);
  });
});
