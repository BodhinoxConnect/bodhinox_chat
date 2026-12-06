import { beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const h = vi.hoisted(() => ({ used: 0, packs: 0, limit: 5 as number | null, queries: [] as string[] }));

vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({
    $queryRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      h.queries.push(sql);
      if (sql.includes('usage_counters')) return [{ value: BigInt(h.used) }];
      if (sql.includes('media_objects')) return [{ bytes: BigInt(h.used) }];
      return [];
    },
    $executeRaw: async () => 1,
  }),
}));
vi.mock('./usage', () => ({
  usagePeriod: () => '2026-11',
  aiCreditState: async () => ({ usedQuarters: h.used, packQuarters: h.packs }),
  aiCreditLimitQuarters: (plan: number, s: { usedQuarters: number; packQuarters: number }) => Math.max(s.usedQuarters, plan * 4) + s.packQuarters,
  knowledgeBaseBytes: async () => 0,
}));
vi.mock('./entitlements', async () => {
  const { PlanLimitError } = await vi.importActual<typeof import('./entitlements')>('./entitlements');
  return {
    PlanLimitError,
    limitMessage: () => 'AI credits this month',
    getEntitlements: async () => ({ planName: 'Free', limits: { ai_messages: h.limit } }),
    requireWithinLimit: async (_tx: unknown, _id: string, key: string, wanted: number) => {
      if (h.limit !== null && wanted > h.limit) throw new PlanLimitError(`over ${key}`);
    },
  };
});

import { PlanLimitError } from './entitlements';
import { requireAiCreditRoom, requireStorageRoom } from './limits';

beforeEach(() => {
  Object.assign(h, { used: 0, packs: 0, limit: 5, queries: [] });
});

describe('AI credits (quarter credits; a reply is 4, a helper 1)', () => {
  it('allows a reply while a whole credit fits in the plan', async () => {
    h.used = 16; // 4 of 5 credits
    await expect(requireAiCreditRoom(ACCOUNT, 4)).resolves.toBeUndefined();
  });

  it('refuses a reply with three quarters left, but allows a helper', async () => {
    h.used = 17;
    await expect(requireAiCreditRoom(ACCOUNT, 4)).rejects.toBeInstanceOf(PlanLimitError);
    await expect(requireAiCreditRoom(ACCOUNT, 1)).resolves.toBeUndefined();
  });

  it('adds unspent pack credits after the plan', async () => {
    h.used = 20;
    await expect(requireAiCreditRoom(ACCOUNT, 1)).rejects.toBeInstanceOf(PlanLimitError);
    h.packs = 4;
    await expect(requireAiCreditRoom(ACCOUNT, 4)).resolves.toBeUndefined();
  });

  it('allows any amount without a limit', async () => {
    h.used = 10_000;
    h.limit = null;
    await expect(requireAiCreditRoom(ACCOUNT, 4)).resolves.toBeUndefined();
  });
});

describe('storage', () => {
  const tx = () => ({
    $queryRaw: async () => [{ bytes: BigInt(h.used) }],
    $executeRaw: async () => 1,
  }) as never;

  it('skips the check when nothing is added', async () => {
    h.used = 999;
    await expect(requireStorageRoom(tx(), ACCOUNT, 0)).resolves.toBeUndefined();
    await expect(requireStorageRoom(tx(), ACCOUNT, -10)).resolves.toBeUndefined();
  });

  it('refuses an upload past the limit', async () => {
    h.used = 3;
    await expect(requireStorageRoom(tx(), ACCOUNT, 2)).resolves.toBeUndefined();
    await expect(requireStorageRoom(tx(), ACCOUNT, 3)).rejects.toBeInstanceOf(PlanLimitError);
  });
});
