import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ requireRole: vi.fn(), calls: [] as unknown[][] }));
vi.mock('@/lib/auth/account', async (orig) => ({ ...(await orig<typeof import('@/lib/auth/account')>()), requireRole: h.requireRole }));

import { ForbiddenError } from '@/lib/auth/account';
import { GET } from './route';

/** Records every filter as [table, method, ...args] and answers one row per table. */
const db = {
  from(table: string) {
    const query: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'neq', 'order', 'range'])
      query[method] = (...args: unknown[]) => { h.calls.push([table, method, ...args]); return query; };
    // The second page is empty, which ends fetchAllPages.
    query.then = (resolve: (value: unknown) => unknown) => {
      const [, , from] = h.calls.findLast(([t, method]) => t === table && method === 'range')!;
      return resolve({ data: from === 0 ? [{ id: `${table}-1` }] : [], error: null });
    };
    return query;
  },
};

beforeEach(() => {
  h.calls.length = 0;
  h.requireRole.mockReset().mockResolvedValue({ db, accountId: 'account-a' });
});

describe('GET /api/quick-replies/options', () => {
  it('leaves website chat and Messenger flows out, inside the workspace', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ automations: [{ id: 'automations-1' }], flows: [{ id: 'flows-1' }] });
    expect(h.calls).toContainEqual(['flows', 'neq', 'channel_scope', 'webchat']);
    expect(h.calls).toContainEqual(['flows', 'neq', 'channel_scope', 'messenger']);
    expect(h.calls).toContainEqual(['flows', 'eq', 'account_id', 'account-a']);
    expect(h.calls.filter(([table, method]) => table === 'automations' && method === 'neq')).toEqual([]);
  });

  it('answers the role error unchanged', async () => {
    h.requireRole.mockRejectedValue(new ForbiddenError('no'));
    const res = await GET();
    expect(h.requireRole).toHaveBeenCalledWith('agent');
    expect(res.status).toBe(403);
    expect(h.calls).toEqual([]);
  });
});
