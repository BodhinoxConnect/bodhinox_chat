import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';

const db = vi.hoisted(() => ({ tx: null as unknown }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: (_ctx: unknown, work: (tx: unknown) => unknown) => work(db.tx) }));
vi.mock('@/lib/billing/entitlements', async (original) => {
  const real = await original<typeof import('@/lib/billing/entitlements')>();
  return { ...real, requireFeature: async () => { throw new real.PlanLimitError('Not in your plan'); } };
});

import { loadSegmentFilter, segmentCards } from './segments';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const SEGMENT = '33333333-3333-4333-8333-333333333333';

function fakeTx() {
  const statements: string[] = [];
  const tx = {
    $queryRaw: async (sql: Prisma.Sql) => {
      statements.push(sql.sql);
      return [{ filter: { conditions: [{ field: 'name', op: 'is_not_empty' }] } }];
    },
  } as unknown as TenantTransaction;
  return { tx, statements };
}

describe('loadSegmentFilter', () => {
  it('reads without a row lock so viewers can preview and page segments', async () => {
    const { tx, statements } = fakeTx();
    const filter = await loadSegmentFilter(tx, ACCOUNT, SEGMENT);
    expect(filter.conditions).toHaveLength(1);
    expect(statements[0]).toContain('FROM segments');
    expect(statements[0]).not.toMatch(/FOR\s+(SHARE|UPDATE)/i);
  });

  it('locks the segment only when a write path asks for it', async () => {
    const { tx, statements } = fakeTx();
    await loadSegmentFilter(tx, ACCOUNT, SEGMENT, { lock: true });
    expect(statements[0]).toMatch(/FOR SHARE\s*$/);
  });
});

describe('segmentCards', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  const tagged = { conditions: [{ field: 'tags', op: 'has_any', tagIds: [SEGMENT] }] };
  const campaign = (op: string) => ({ conditions: [{ field: 'campaign', broadcastId: SEGMENT, op }] });
  /** One saved segment; `tags` answers the look-up of its tags. */
  const card = async (filter: unknown, role: 'agent' | 'viewer' = 'agent', tags: () => unknown[] = () => []) => {
    db.tx = { $executeRaw: async () => 0, $queryRaw: async (sql: Prisma.Sql | TemplateStringsArray) => {
      const text = 'sql' in sql ? sql.sql : sql.join('?');
      if (text.includes('FROM segments')) return [{ id: SEGMENT, name: 'S', filter }];
      if (text.includes('FROM tags')) return tags();
      return [];
    } };
    const [{ total, unavailable, agents_only, all_chats_only }] = await segmentCards({ accountId: ACCOUNT, role });
    return { total, unavailable, agents_only, all_chats_only };
  };

  it('calls a segment broken only when something it names is gone or not in the plan', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await card(tagged)).toEqual({ total: null });
    expect(await card(campaign('failed'))).toEqual({ total: null });
    expect(error).not.toHaveBeenCalled();
    expect(await card(tagged, 'agent', () => { throw new Error('timeout'); })).toEqual({ total: null, unavailable: true });
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('does not count "WhatsApp form" for a member who may see only some chats (backlog 180)', async () => {
    vi.stubEnv('FORM_REPORTS_ENABLED', 'true');
    // The fake database does not say that the member sees every chat.
    expect(await card({ conditions: [{ field: 'form_status', formId: SEGMENT, op: 'completed' }] })).toEqual({ total: null, unavailable: true, all_chats_only: true });
  });

  it('does not count a payment group for a viewer, and changes nothing while the switch is off', async () => {
    vi.stubEnv('CAMPAIGN_PAYMENT_RESULTS_ENABLED', 'true');
    expect(await card(campaign('did_not_buy'), 'viewer')).toEqual({ total: null, unavailable: true, agents_only: true });
    expect(await card(campaign('failed'), 'viewer')).toEqual({ total: null });
    vi.stubEnv('CAMPAIGN_PAYMENT_RESULTS_ENABLED', '');
    expect(await card(campaign('did_not_buy'), 'viewer')).toEqual({ total: null });
  });
});
