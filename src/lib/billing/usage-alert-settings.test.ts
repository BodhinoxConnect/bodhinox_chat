// v1.3-e: what a usage alert settings save accepts, and that nothing is read while the switch is off. Real RLS and
// sends: usage-alert-settings, usage-alerts and spend-alert .integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';

const h = vi.hoisted(() => ({ withTenant: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }));

import { parseUsageAlertSettingsInput, readUsageAlertConfig, runSpendAlert, usageAlertRecipients, usageAlertSettingsEnabled } from './usage-alert-settings';

const A = '11111111-1111-4111-8111-111111111111';
const id = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`;
const parse = (over: Record<string, unknown> = {}) => parseUsageAlertSettingsInput({ thresholds: [80], recipients: null, spend_alert_amount: null, ...over });
const tx = (rows: unknown[]) => {
  const query = vi.fn(async () => rows);
  return { query, tx: { $queryRaw: query } as unknown as TenantTransaction };
};

beforeEach(() => { h.withTenant.mockReset(); vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', 'true'); });
afterEach(() => vi.unstubAllEnvs());

describe('parseUsageAlertSettingsInput', () => {
  it('adds 100, sorts and drops repeats', () => {
    expect(parse({ thresholds: [90, 50, 90] }).thresholds).toEqual([50, 90, 100]);
    expect(parse({ thresholds: [] }).thresholds).toEqual([100]);
    expect(parse({ thresholds: [10, 20, 30, 100] }).thresholds).toEqual([10, 20, 30, 100]);
  });

  it.each([[[10, 20, 30, 40]], [[9]], [[101]], [[80.5]], [['80']], [[null]], ['80'], [null]])('refuses levels %j', (thresholds) => {
    expect(() => parse({ thresholds })).toThrow('invalid_thresholds');
  });

  it.each([null, [], 'x', { thresholds: [80] }, { thresholds: [80], recipients: null, amount: null },
    { thresholds: [80], recipients: null, spend_alert_amount: null, currency: 'USD' }])('refuses the body %j', (body) => {
    expect(() => parseUsageAlertSettingsInput(body)).toThrow('invalid_thresholds');
  });

  it('takes everyone (null) or 1 to 20 different ids', () => {
    expect(parse().recipients).toBeNull();
    expect(parse({ recipients: [A.toUpperCase()] }).recipients).toEqual([A]);
    const many = Array.from({ length: 21 }, (_, n) => id(n));
    expect(parse({ recipients: many.slice(1) }).recipients).toHaveLength(20);
    for (const recipients of [[], many, ['x'], [1], [id(1), id(1)], 'all', undefined])
      expect(() => parse({ recipients })).toThrow('invalid_recipients');
  });

  it('takes no amount (null) or one above 0, rounded to 2 decimals', () => {
    expect(parse().spend_alert_amount).toBeNull();
    expect(parse({ spend_alert_amount: 12.345 }).spend_alert_amount).toBe(12.35);
    expect(parse({ spend_alert_amount: 100_000_000 }).spend_alert_amount).toBe(100_000_000);
    for (const spend_alert_amount of [0, 0.001, -1, NaN, Infinity, 100_000_001, '5', undefined])
      expect(() => parse({ spend_alert_amount })).toThrow('invalid_amount');
  });
});

describe('the switch', () => {
  it('is on only for exactly true', () => {
    for (const value of [undefined, '', 'TRUE', '1', 'true ']) expect(usageAlertSettingsEnabled({ USAGE_ALERT_SETTINGS_ENABLED: value })).toBe(false);
    expect(usageAlertSettingsEnabled({ USAGE_ALERT_SETTINGS_ENABLED: 'true' })).toBe(true);
  });

  it('off: 80 and 100 for everyone without a query, and no spend alert', async () => {
    vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', '');
    const t = tx([{ usage_thresholds: [50, 100], usage_recipients: [A] }]);
    expect(await readUsageAlertConfig(t.tx, A)).toEqual({ thresholds: [80, 100], recipients: null });
    expect(t.query).not.toHaveBeenCalled();
    expect(await runSpendAlert(A)).toBe(false);
    expect(h.withTenant).not.toHaveBeenCalled();
  });

  it('on: the saved levels in order, or 80, 90 and 100', async () => {
    expect(await readUsageAlertConfig(tx([]).tx, A)).toEqual({ thresholds: [80, 90, 100], recipients: null });
    expect(await readUsageAlertConfig(tx([{ usage_thresholds: null, usage_recipients: null }]).tx, A)).toEqual({ thresholds: [80, 90, 100], recipients: null });
    expect(await readUsageAlertConfig(tx([{ usage_thresholds: [100, 50], usage_recipients: [A] }]).tx, A)).toEqual({ thresholds: [50, 100], recipients: [A] });
  });
});

it('keeps the chosen people who are still owners or admins, and falls back to all of them', async () => {
  const rows = [{ user_id: id(1) }, { user_id: id(2) }];
  expect(await usageAlertRecipients(tx(rows).tx, A, null)).toEqual([id(1), id(2)]);
  expect(await usageAlertRecipients(tx(rows).tx, A, [id(2), id(3)])).toEqual([id(2)]);
  expect(await usageAlertRecipients(tx(rows).tx, A, [id(3)])).toEqual([id(1), id(2)]);
});
