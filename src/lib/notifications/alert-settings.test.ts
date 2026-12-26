import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import { AlertSettingsError, DEFAULT_INSTANT_EVENTS, instantAlertEmailEnabled, instantEmailApplies, parseAlertSettingsInput, URGENT_ALERT_EVENTS } from './alert-settings';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
// Any urgent event whose feature is hidden cannot be chosen.
const selectable = URGENT_ALERT_EVENTS.filter((event) => event !== 'ai_key_failing');
const txWith = (rows: unknown[]) => {
  const query = vi.fn(async () => rows);
  return { tx: { $queryRaw: query } as unknown as TenantTransaction, query };
};
afterEach(() => vi.unstubAllEnvs());

describe('alert settings (v1.3-a)', () => {
  it('is on only for exactly "true"', () => {
    for (const value of [undefined, '', 'TRUE', 'true ', '1', 'false'])
      expect(instantAlertEmailEnabled({ INSTANT_ALERT_EMAIL_ENABLED: value })).toBe(false);
    expect(instantAlertEmailEnabled({ INSTANT_ALERT_EMAIL_ENABLED: 'true' })).toBe(true);
  });

  it('accepts a subset and returns it in the fixed order', () => {
    expect(parseAlertSettingsInput({ instant_events: ['sla_breach', 'number_quality'] }, selectable)).toEqual(['number_quality', 'sla_breach']);
    expect(parseAlertSettingsInput({ instant_events: [] }, selectable)).toEqual([]);
  });

  it.each([
    [null], [[]], ['x'], [{}], [{ instant_events: 'sla_breach' }], [{ instant_events: ['mention'] }], [{ instant_events: [1] }],
    [{ instant_events: ['sla_breach', 'sla_breach'] }], [{ instant_events: ['ai_key_failing'] }], [{ instant_events: [], failure_summary: 'daily' }],
  ])('refuses %j', (body) => {
    expect(() => parseAlertSettingsInput(body, selectable)).toThrow(AlertSettingsError);
  });

  it('asks the database only for an urgent event with the switch on', async () => {
    vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', '');
    const none = txWith([]);
    expect(await instantEmailApplies(none.tx, ACCOUNT, 'flow_failed')).toBe(false);
    vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', 'true');
    expect(await instantEmailApplies(none.tx, ACCOUNT, 'mention')).toBe(false);
    expect(none.query).not.toHaveBeenCalled();
    // Never saved: every urgent event. Saved: only the listed ones.
    expect(await instantEmailApplies(none.tx, ACCOUNT, 'flow_failed')).toBe(true);
    expect(await instantEmailApplies(txWith([{ instant_events: ['usage_limit'] }]).tx, ACCOUNT, 'flow_failed')).toBe(false);
    expect(await instantEmailApplies(txWith([{ instant_events: [] }]).tx, ACCOUNT, 'usage_limit')).toBe(false);
  });

  it('sends assignments (A03 236) at once only where an admin chose them', async () => {
    vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', 'true');
    expect(DEFAULT_INSTANT_EVENTS).toEqual(['number_quality', 'flow_failed', 'webhook_disabled', 'usage_limit', 'ai_key_failing', 'sla_breach', 'handoff_unassigned']);
    expect(await instantEmailApplies(txWith([]).tx, ACCOUNT, 'conversation_assigned')).toBe(false);
    expect(await instantEmailApplies(txWith([{ instant_events: ['conversation_assigned'] }]).tx, ACCOUNT, 'conversation_assigned')).toBe(true);
  });
});
