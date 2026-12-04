import { describe, expect, it, vi } from 'vitest';
import type { AuthTransaction } from '@/lib/auth/service';
import { assignInitialPlan, newWorkspacePlan, newWorkspaceTrial } from './new-workspace-plan';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';

function fakeTx() {
  const queryRaw = vi.fn(async (...args: unknown[]) => (args.length ? [{ assigned: true }] : []));
  return { tx: { $queryRaw: queryRaw, $executeRaw: vi.fn() } as unknown as AuthTransaction, queryRaw };
}
const call = (queryRaw: ReturnType<typeof fakeTx>['queryRaw']) => {
  const [strings, ...values] = queryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
  return { sql: strings.join('?'), values };
};

describe('NEW_WORKSPACE_PLAN and the new-workspace trial', () => {
  it('while unset, starts a one-per-person 14-day Growth trial through the definer', async () => {
    expect(newWorkspacePlan({})).toBeNull();
    expect(newWorkspacePlan({ NEW_WORKSPACE_PLAN: '  ' })).toBeNull();
    const { tx, queryRaw } = fakeTx();
    expect(await assignInitialPlan(tx, ACCOUNT, USER, {})).toBe(true);
    const { sql, values } = call(queryRaw);
    expect(sql).toContain('billing_assign_initial_plan');
    expect(values).toEqual([ACCOUNT, USER, 'pro', 14]);
  });

  it('NEW_WORKSPACE_TRIAL_DAYS=0 restores the lowest plan with no trial (NULL to the two-argument definer)', async () => {
    const { tx, queryRaw } = fakeTx();
    expect(await assignInitialPlan(tx, ACCOUNT, USER, { NEW_WORKSPACE_TRIAL_DAYS: '0' })).toBe(true);
    expect(call(queryRaw).values).toEqual([ACCOUNT, null]);
  });

  it('assigns the configured plan, with no trial, when NEW_WORKSPACE_PLAN is set', async () => {
    const { tx, queryRaw } = fakeTx();
    expect(await assignInitialPlan(tx, ACCOUNT, USER, { NEW_WORKSPACE_PLAN: 'free', NEW_WORKSPACE_TRIAL_DAYS: '30' })).toBe(true);
    const { sql, values } = call(queryRaw);
    expect(sql).toContain('billing_assign_initial_plan');
    expect(values).toEqual([ACCOUNT, 'free']);
  });

  it('refuses a malformed plan id instead of handing out a default', () => {
    expect(() => newWorkspacePlan({ NEW_WORKSPACE_PLAN: 'Free Plan' })).toThrow(/NEW_WORKSPACE_PLAN/);
  });

  it('parses the trial overrides and refuses malformed ones', () => {
    expect(newWorkspaceTrial({})).toEqual({ plan: 'pro', days: 14 });
    expect(newWorkspaceTrial({ NEW_WORKSPACE_TRIAL_PLAN: ' basic ', NEW_WORKSPACE_TRIAL_DAYS: ' 7 ' })).toEqual({ plan: 'basic', days: 7 });
    expect(newWorkspaceTrial({ NEW_WORKSPACE_TRIAL_DAYS: '0' })).toEqual({ plan: 'pro', days: 0 });
    for (const days of ['-1', '1.5', '91', 'two']) expect(() => newWorkspaceTrial({ NEW_WORKSPACE_TRIAL_DAYS: days }), days).toThrow(/NEW_WORKSPACE_TRIAL_DAYS/);
    expect(() => newWorkspaceTrial({ NEW_WORKSPACE_TRIAL_PLAN: 'Pro!' })).toThrow(/NEW_WORKSPACE_TRIAL_PLAN/);
  });
});
