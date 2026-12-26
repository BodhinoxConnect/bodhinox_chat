// whatsapp.message_cost_sync: the figures by number and the older months (backlog 321) come after the spend alert, and only while
// WHATSAPP_SPEND_REPORT_ENABLED is on.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ order: [] as string[] }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: vi.fn() }));
vi.mock('@/lib/data/admin', () => ({ createAdminClient: () => ({}) }));
vi.mock('./scope', () => ({ withJobScope: (_scope: unknown, fn: () => unknown) => fn() }));
vi.mock('@/lib/whatsapp/message-cost-sync', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/message-cost-sync')>()), runMessageCostSync: async (id: string) => { h.order.push(`sync ${id}`); },
}));
vi.mock('@/lib/billing/usage-alert-settings', () => ({ runSpendAlert: async (id: string) => { h.order.push(`alert ${id}`); } }));
vi.mock('@/lib/whatsapp/spend-sync', () => ({ syncSpendHistory: async (id: string) => { h.order.push(`history ${id}`); } }));

import { handleJob } from './handlers';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const run = () => handleJob({ id: '33333333-3333-4333-8333-333333333333', type: 'whatsapp.message_cost_sync', tenant_id: ACCOUNT, payload: {}, attempts: 1,
  max_attempts: 3 } as unknown as Parameters<typeof handleJob>[0]);

beforeEach(() => { h.order = []; });
afterEach(() => vi.unstubAllEnvs());

it.each([undefined, '', '1', 'TRUE'])('does what it did before while the switch is %s', async (value) => {
  vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', value as string);
  await run();
  expect(h.order).toEqual([`sync ${ACCOUNT}`, `alert ${ACCOUNT}`]);
});

it('reads by number and further back after the alert while the switch is on', async () => {
  vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', 'true');
  await run();
  expect(h.order).toEqual([`sync ${ACCOUNT}`, `alert ${ACCOUNT}`, `history ${ACCOUNT}`]);
});
