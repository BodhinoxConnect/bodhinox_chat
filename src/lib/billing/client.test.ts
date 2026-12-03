import { expect, it, vi } from 'vitest';

const authFetch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/client', () => ({ authFetch }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: null }) }));
import { invalidatePlan, limitUsage, loadPlan } from './client';

it('reads the plan once per page until it is invalidated (e.g. after an add-on purchase)', async () => {
  authFetch.mockImplementation(async () => new Response(JSON.stringify({ planName: 'Starter' })));
  await loadPlan('acc_1');
  await loadPlan('acc_1');
  expect(authFetch).toHaveBeenCalledTimes(1);
  invalidatePlan();
  await expect(loadPlan('acc_1')).resolves.toMatchObject({ planName: 'Starter' });
  expect(authFetch).toHaveBeenCalledTimes(2);
});

it('reports a capped limit against its usage, and nothing when unlimited or unknown', () => {
  const plan = { limits: { whatsapp_numbers: 3, instagram_accounts: null }, usage: { whatsapp_numbers: 2 } } as unknown as Parameters<typeof limitUsage>[0];
  expect(limitUsage(plan, 'whatsapp_numbers')).toEqual({ used: 2, limit: 3 });
  expect(limitUsage(plan, 'instagram_accounts')).toBeNull();
  expect(limitUsage(null, 'whatsapp_numbers')).toBeNull();
  expect(limitUsage(undefined, 'whatsapp_numbers')).toBeNull();
});
