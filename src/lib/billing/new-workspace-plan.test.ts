import { describe, expect, it, vi } from 'vitest';
import type { AuthTransaction } from '@/lib/auth/service';
import { assignInitialPlan, newWorkspacePlan, newWorkspaceTrial, trialChargeStart, trialDaysWithPayment } from './new-workspace-plan';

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
  it('while unset, starts a one-per-person 7-day Growth trial through the definer', async () => {
    expect(newWorkspacePlan({})).toBeNull();
    expect(newWorkspacePlan({ NEW_WORKSPACE_PLAN: '  ' })).toBeNull();
    const { tx, queryRaw } = fakeTx();
    expect(await assignInitialPlan(tx, ACCOUNT, USER, {})).toBe(true);
    const { sql, values } = call(queryRaw);
    expect(sql).toContain('billing_assign_initial_plan');
    expect(values).toEqual([ACCOUNT, USER, 'pro', 7]);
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
    expect(newWorkspaceTrial({})).toEqual({ plan: 'pro', days: 7 });
    expect(newWorkspaceTrial({ NEW_WORKSPACE_TRIAL_PLAN: ' basic ', NEW_WORKSPACE_TRIAL_DAYS: ' 7 ' })).toEqual({ plan: 'basic', days: 7 });
    expect(newWorkspaceTrial({ NEW_WORKSPACE_TRIAL_DAYS: '0' })).toEqual({ plan: 'pro', days: 0 });
    for (const days of ['-1', '1.5', '91', 'two']) expect(() => newWorkspaceTrial({ NEW_WORKSPACE_TRIAL_DAYS: days }), days).toThrow(/NEW_WORKSPACE_TRIAL_DAYS/);
    expect(() => newWorkspaceTrial({ NEW_WORKSPACE_TRIAL_PLAN: 'Pro!' })).toThrow(/NEW_WORKSPACE_TRIAL_PLAN/);
  });

  it('parses the with-payment trial days: default 14, never below the no-card trial, malformed refused', () => {
    expect(trialDaysWithPayment({})).toBe(14);
    expect(trialDaysWithPayment({ NEW_WORKSPACE_TRIAL_DAYS_WITH_PAYMENT: ' 21 ' })).toBe(21);
    expect(trialDaysWithPayment({ NEW_WORKSPACE_TRIAL_DAYS_WITH_PAYMENT: '5' })).toBe(7);
    expect(trialDaysWithPayment({ NEW_WORKSPACE_TRIAL_DAYS: '10', NEW_WORKSPACE_TRIAL_DAYS_WITH_PAYMENT: '3' })).toBe(10);
    for (const days of ['-1', '1.5', '91', 'two']) expect(() => trialDaysWithPayment({ NEW_WORKSPACE_TRIAL_DAYS_WITH_PAYMENT: days }), days).toThrow(/NEW_WORKSPACE_TRIAL_DAYS_WITH_PAYMENT/);
  });
});

describe('trialChargeStart', () => {
  const DAY = 86_400_000;
  const start = new Date('2094-01-01T00:00:00Z');
  const day = (n: number) => new Date(start.getTime() + n * DAY);
  const trial = { startedAt: start, endsAt: day(7) };

  it('defers the first charge to day 14 from the trial start, inside the no-card trial and after it ended', () => {
    expect(trialChargeStart(trial, 14, day(2))).toEqual(day(14));
    expect(trialChargeStart(trial, 14, day(9.5))).toEqual(day(14));
  });

  it('charges now once day 14 is past or less than 15 minutes away, and with no trial at all', () => {
    expect(trialChargeStart(trial, 14, day(14))).toBeNull();
    expect(trialChargeStart(trial, 14, day(20))).toBeNull();
    expect(trialChargeStart(trial, 14, new Date(day(14).getTime() - 10 * 60_000))).toBeNull();
    expect(trialChargeStart(trial, 14, new Date(day(14).getTime() - 20 * 60_000))).toEqual(day(14));
    expect(trialChargeStart(null, 14, day(1))).toBeNull();
  });

  it('never ends before the no-card trial itself (payment days below trial days, or a longer older trial)', () => {
    expect(trialChargeStart(trial, 5, day(1))).toEqual(day(7));
    expect(trialChargeStart({ startedAt: start, endsAt: day(14) }, 7, day(3))).toEqual(day(14));
  });
});
