import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ withTenant: vi.fn(async () => { throw new Error('database read'); }) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));

import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withDryRun } from '@/lib/runtime/dry-run-guard';
import { ConsentSuppressedError } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { checkSendGuard, definitelyNotSent, loadActiveSendGuard, quietHoldUntil, releaseSendGuard, type ActiveSendGuard } from './guard';
import { SEND_GUARD_DEFAULTS } from './settings';

const guard = (workspaceZone = 'Asia/Kolkata', patch: Partial<ActiveSendGuard['settings']> = {}): ActiveSendGuard =>
  ({ settings: { ...SEND_GUARD_DEFAULTS, ...patch }, workspaceZone });
const until = (now: string, phone: string | null, g = guard()) => quietHoldUntil(g, phone, new Date(now))?.toISOString() ?? null;
const INDIA = '+919812345678', DUBAI = '+971501234567', US = '+14155550123', UK = '+447700900123';

describe('quietHoldUntil', () => {
  it.each([
    ['20:59 is allowed', '2027-03-13T15:29:00Z', null], ['21:00 waits for the next morning', '2027-03-13T15:30:00Z', '2027-03-14T03:30:00.000Z'],
    ['08:59 waits for the same morning', '2027-03-14T03:29:00Z', '2027-03-14T03:30:00.000Z'], ['09:00 is allowed', '2027-03-14T03:30:00Z', null],
  ])('India, 21:00 to 09:00: %s', (_name, now, expected) => { expect(until(now, INDIA)).toBe(expected); });

  it("uses the contact's own zone when known, else the workspace's", () => {
    // 21:10 in India is 19:40 in Dubai.
    expect(until('2027-03-13T15:40:00Z', DUBAI)).toBeNull();
    expect(until('2027-03-13T17:00:00Z', DUBAI)).toBe('2027-03-14T05:00:00.000Z');
    expect(until('2027-03-13T15:40:00Z', US)).toBe('2027-03-14T03:30:00.000Z');
    expect(until('2027-03-13T15:40:00Z', null)).toBe('2027-03-14T03:30:00.000Z');
  });

  it('opens at 09:00 local on the morning the clocks change', () => {
    expect(until('2027-03-27T22:00:00Z', UK)).toBe('2027-03-28T08:00:00.000Z');
    expect(until('2027-03-26T22:00:00Z', UK)).toBe('2027-03-27T09:00:00.000Z');
  });

  it('never holds with quiet hours off', () => {
    expect(until('2027-03-13T20:00:00Z', INDIA, guard('Asia/Kolkata', { quietHoursEnabled: false }))).toBeNull();
  });
});

describe('checkSendGuard without the database', () => {
  const send = (category: string | null | undefined) => checkSendGuard({
    accountId: 'a', contactId: 'c', phone: INDIA, category, key: 'k', source: 'campaign', now: new Date('2027-03-13T20:00:00Z'),
    guard: guard('Asia/Kolkata', { weeklyMarketingLimit: 1 }),
  });
  beforeEach(() => { vi.stubEnv('SEND_GUARD_ENABLED', 'true'); h.withTenant.mockClear(); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('allows everything with the switch off and never queries', async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', '');
    expect(await send('MARKETING')).toEqual({ kind: 'allow', reserved: false });
    expect(await checkSendGuard({ accountId: 'a', contactId: 'c', category: 'MARKETING', key: 'k', source: 'flow' })).toEqual({ kind: 'allow', reserved: false });
    expect(await loadActiveSendGuard('a')).toBeNull();
    await releaseSendGuard('a', 'k');
    expect(h.withTenant).not.toHaveBeenCalled();
  });

  it.each(['UTILITY', 'Authentication', '', null, undefined])('never guards category %j', async (category) => {
    expect(await send(category)).toEqual({ kind: 'allow', reserved: false });
    expect(h.withTenant).not.toHaveBeenCalled();
  });

  it('allows a dry run without writing', async () => {
    await withDryRun(async () => {
      expect(await send('MARKETING')).toEqual({ kind: 'allow', reserved: false });
      await releaseSendGuard('a', 'k');
    });
    expect(h.withTenant).not.toHaveBeenCalled();
  });

  it('holds marketing at night, whatever the case, before touching the limit', async () => {
    expect(await send('Marketing')).toEqual({ kind: 'hold', until: new Date('2027-03-14T03:30:00Z') });
    expect(h.withTenant).not.toHaveBeenCalled();
  });
});

it('only a refusal proves a message was not sent', () => {
  const meta = (httpStatus: number) => new MetaApiError('Refused', { httpStatus, code: 131026 });
  expect(definitelyNotSent(meta(400))).toBe(true);
  expect(definitelyNotSent(new ConsentSuppressedError())).toBe(true);
  for (const error of [meta(500), new UncertainDispatchError(), new Error('database unavailable'), null]) expect(definitelyNotSent(error)).toBe(false);
});
