import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import { fewestOpen, readAssignMethod, rotationAfter, workloadRoutingEnabled } from './routing';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
afterEach(() => vi.unstubAllEnvs());

describe('assignment by workload (ie-c)', () => {
  it('picks the fewest open chats, the first of equals, and counts a missing member as 0', () => {
    expect(fewestOpen(['a', 'b', 'c'], new Map([['a', 2], ['b', 1], ['c', 1]]))).toBe('b');
    expect(fewestOpen(['a', 'b'], new Map([['a', 1]]))).toBe('b');
    expect(fewestOpen(['b', 'a'], new Map())).toBe('b');
    expect(fewestOpen([], new Map([['a', 0]]))).toBeNull();
  });
  it('starts the order after the last member, wrapping', () => {
    expect(rotationAfter(['a', 'b', 'c'], 'a')).toEqual(['b', 'c', 'a']);
    expect(rotationAfter(['a', 'b', 'c'], 'C')).toEqual(['a', 'b', 'c']);
    expect(rotationAfter(['a', 'b', 'c'], null)).toEqual(['a', 'b', 'c']);
    expect(rotationAfter(['a', 'b', 'c'], 'gone')).toEqual(['a', 'b', 'c']);
  });
  it('is on only for exactly "true"', () => {
    expect(workloadRoutingEnabled({ ROUTING_WORKLOAD_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', '1', 'TRUE', ' true']) expect(workloadRoutingEnabled({ ROUTING_WORKLOAD_ENABLED: value })).toBe(false);
  });
  it('reads nothing while the switch is off, and takes turns for an unknown value', async () => {
    const query = vi.fn(async () => [{ method: 'fewest_open' }]);
    const tx = { $queryRaw: query } as unknown as TenantTransaction;
    vi.stubEnv('ROUTING_WORKLOAD_ENABLED', '');
    expect(await readAssignMethod(tx, ACCOUNT)).toBe('round_robin');
    expect(query).not.toHaveBeenCalled();
    vi.stubEnv('ROUTING_WORKLOAD_ENABLED', 'true');
    expect(await readAssignMethod(tx, ACCOUNT)).toBe('fewest_open');
    query.mockResolvedValueOnce([{ method: 'smart' }]);
    expect(await readAssignMethod(tx, ACCOUNT)).toBe('round_robin');
    query.mockResolvedValueOnce([]);
    expect(await readAssignMethod(tx, ACCOUNT)).toBe('round_robin');
  });
});
