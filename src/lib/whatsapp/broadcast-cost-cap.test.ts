// ie-e: deliverBroadcast asks for the cost of the next people before sending to them and stops where the cap does.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataClient } from '@/lib/data/types';

const mocks = vi.hoisted(() => ({ send: vi.fn(), intents: [] as string[], released: [] as string[], verdicts: {} as Record<string, unknown> }));
vi.mock('./send-retry-log', () => ({ recordSendRetry: async () => {} }));
vi.mock('./meta-api', async (original) => ({ ...(await original<typeof import('./meta-api')>()), sendTemplateMessage: mocks.send }));
vi.mock('@/lib/jobs/dispatch', () => ({
  dispatchOnce: async (_account: string, key: string, send: () => unknown) => { mocks.intents.push(key); return send(); },
  UncertainDispatchError: class extends Error {},
}));
vi.mock('@/lib/send-guard/guard', async (original) => ({
  ...(await original<typeof import('@/lib/send-guard/guard')>()),
  releaseSendGuard: async (_account: string, key: string) => { mocks.released.push(key); },
  loadActiveSendGuard: async () => (Object.keys(mocks.verdicts).length ? {} : null),
  checkSendGuard: async ({ phone }: { phone: string }) => mocks.verdicts[phone] ?? { kind: 'allow', reserved: false },
}));
import { COST_CLAIM_BATCH, deliverBroadcast } from './broadcast-core';

const updates: { id: unknown; status: unknown }[] = [];
const db = (() => {
  let pending: Record<string, unknown> | null = null;
  const chain = {
    update: (row: Record<string, unknown>) => ((pending = row), chain),
    eq: (field: string, value: unknown) => { if (pending && field === 'id') updates.push({ id: value, status: pending.status }); pending = null; return chain; },
    select: () => chain, neq: () => chain, in: () => chain,
    then: (resolve: (value: unknown) => unknown) => Promise.resolve({ error: null, count: 0, data: [] }).then(resolve),
  };
  return { from: () => chain } as unknown as DataClient;
})();
const phone = (i: number) => `1202555${String(i).padStart(4, '0')}`;
const plan = (n: number) => ({
  broadcastId: 'b', templateName: 't', templateLanguage: 'en', phoneNumberId: 'pn', accessToken: 'x', templateRow: null, rejected: 0,
  planned: Array.from({ length: n }, (_, i) => ({ recipientRowId: `r${i}`, phone: phone(i), params: [] as string[], clickToken: null })),
});
const options = { accountId: 'acct', assertLease: () => {}, attemptId: 'job' };
type Upcoming = { recipientRowId: string }[];
const ids = (calls: Upcoming[][]) => calls.map(([chunk]) => chunk.map((r) => r.recipientRowId));

describe('the cost claim in a dispatch pass', () => {
  beforeEach(() => {
    mocks.send.mockReset().mockImplementation(async () => ({ messageId: 'm' }));
    mocks.intents.length = 0; mocks.released.length = 0; updates.length = 0; mocks.verdicts = {};
  });

  it('claims the next batch from the current person, and again only after it', async () => {
    const claimCost = vi.fn(async (upcoming: Upcoming) => upcoming.length);
    expect(await deliverBroadcast(db, plan(COST_CLAIM_BATCH + 3), { ...options, claimCost })).toEqual({ throttled: false, sent: 23 });
    const calls = ids(claimCost.mock.calls);
    expect(calls.map((c) => c.length)).toEqual([20, 3]);
    expect([calls[0][0], calls[1][0]]).toEqual(['r0', 'r20']);
  });

  it('sends a partial grant, then stops at the blocked person without an intent', async () => {
    const claimCost = vi.fn<(upcoming: Upcoming) => Promise<number>>().mockResolvedValueOnce(3).mockResolvedValueOnce(0);
    expect(await deliverBroadcast(db, plan(6), { ...options, claimCost })).toEqual({ throttled: false, sent: 3, stopped: true });
    expect(ids(claimCost.mock.calls)[1][0]).toBe('r3');
    expect(mocks.intents).toHaveLength(3);
    expect(updates.map((u) => u.id)).toEqual(['r0', 'r1', 'r2']);
  });

  it('sends nothing when the first claim grants nobody', async () => {
    expect(await deliverBroadcast(db, plan(2), { ...options, claimCost: async () => 0 })).toEqual({ throttled: false, sent: 0, stopped: true });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  it('gives back a marketing slot taken just now when the cap stops it, never an older one', async () => {
    mocks.verdicts = { [phone(0)]: { kind: 'allow', reserved: true, taken: true } };
    await deliverBroadcast(db, plan(1), { ...options, claimCost: async () => 0 });
    expect(mocks.released).toEqual([expect.stringContaining('r0')]);
    mocks.verdicts = { [phone(0)]: { kind: 'allow', reserved: true } };
    await deliverBroadcast(db, plan(1), { ...options, claimCost: async () => 0 });
    expect(mocks.released).toHaveLength(1);
  });

  it('claims nothing once the campaign was stopped', async () => {
    const claimCost = vi.fn(async () => 20);
    expect(await deliverBroadcast(db, plan(2), { ...options, claimCost, shouldStop: async () => true })).toMatchObject({ stopped: true, sent: 0 });
    expect(claimCost).not.toHaveBeenCalled();
  });

  it('ends the pass with the error when a claim fails', async () => {
    const claimCost = vi.fn<(upcoming: Upcoming) => Promise<number>>().mockResolvedValueOnce(1).mockRejectedValueOnce(new Error('database gone'));
    await expect(deliverBroadcast(db, plan(3), { ...options, claimCost })).rejects.toThrow('database gone');
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('never sends past the claimed people when the send guard holds or skips someone in between', async () => {
    mocks.verdicts = { [phone(0)]: { kind: 'skip' }, [phone(2)]: { kind: 'hold', until: new Date(Date.now() + 3_600_000) } };
    const claimCost = vi.fn<(upcoming: Upcoming) => Promise<number>>().mockResolvedValueOnce(3).mockResolvedValueOnce(0);
    // r0 is skipped before any claim; r1..r3 are claimed, r2 of them is held; r4 needs its own claim, which is refused.
    expect(await deliverBroadcast(db, plan(5), { ...options, claimCost })).toMatchObject({ sent: 2, stopped: true });
    expect(ids(claimCost.mock.calls).map((c) => c[0])).toEqual(['r1', 'r4']);
    expect(mocks.send.mock.calls.map(([args]) => args.to)).toEqual([phone(1), phone(3)]);
  });
});
