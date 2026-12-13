// The WhatsApp accounts console: Meta's weekly onboarding limit from the env (default 10),
// amber from 80% and red at the limit, filters read from the query string (anything unknown
// is the unfiltered view) and the list cut at 1000 numbers with a flag.
import { afterEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  platformWhatsAppNumbers: vi.fn(async (): Promise<unknown[]> => []),
  platformEmbeddedSignups: vi.fn(async (): Promise<unknown[]> => []),
  platformEmbeddedSignupWeek: vi.fn(async () => 0),
}));
vi.mock('./db', () => db);

import { loadWhatsAppAccounts, NUMBERS_SHOWN, onboardingLevel, onboardingWeeklyLimit, whatsAppAccountsFilters } from './whatsapp-accounts';

afterEach(() => vi.clearAllMocks());

describe('onboarding limit', () => {
  it('reads META_ONBOARDING_WEEKLY_LIMIT as a positive whole number, else 10', () => {
    expect(onboardingWeeklyLimit({})).toBe(10);
    expect(onboardingWeeklyLimit({ META_ONBOARDING_WEEKLY_LIMIT: ' 200 ' })).toBe(200);
    for (const bad of ['', '0', '-5', '2.5', 'ten', '1e3', '9999999']) expect(onboardingWeeklyLimit({ META_ONBOARDING_WEEKLY_LIMIT: bad }), bad).toBe(10);
  });

  it('is amber from 80% and red at or past the limit', () => {
    expect(onboardingLevel(0, 10)).toBe('ok');
    expect(onboardingLevel(7, 10)).toBe('ok');
    expect(onboardingLevel(8, 10)).toBe('warning');
    expect(onboardingLevel(9, 10)).toBe('warning');
    expect(onboardingLevel(10, 10)).toBe('limit');
    expect(onboardingLevel(12, 10)).toBe('limit');
    expect(onboardingLevel(159, 200)).toBe('ok');
    expect(onboardingLevel(160, 200)).toBe('warning');
    expect(onboardingLevel(200, 200)).toBe('limit');
  });
});

describe('filters', () => {
  it('takes only known values', () => {
    expect(whatsAppAccountsFilters(new URLSearchParams('status=disconnected&problem=1&failures=1')))
      .toEqual({ status: 'disconnected', problem: true, failuresOnly: true });
    expect(whatsAppAccountsFilters(new URLSearchParams('status=connected'))).toEqual({ status: 'connected', problem: false, failuresOnly: false });
    expect(whatsAppAccountsFilters(new URLSearchParams("status=x';drop&problem=yes&failures=true")))
      .toEqual({ status: 'all', problem: false, failuresOnly: false });
  });
});

describe('loadWhatsAppAccounts', () => {
  it('passes the filters on, cuts the list at 1000 with a flag and rates this week against the limit', async () => {
    db.platformWhatsAppNumbers.mockResolvedValueOnce(Array.from({ length: NUMBERS_SHOWN + 1 }, (_, i) => ({ id: String(i) })));
    db.platformEmbeddedSignupWeek.mockResolvedValueOnce(8);
    const result = await loadWhatsAppAccounts({ status: 'connected', problem: true, failuresOnly: true }, {});
    expect(db.platformWhatsAppNumbers).toHaveBeenCalledWith('connected', true, NUMBERS_SHOWN + 1);
    expect(db.platformEmbeddedSignups).toHaveBeenCalledWith(true, 100);
    expect(result.numbers).toHaveLength(NUMBERS_SHOWN);
    expect(result.truncated).toBe(true);
    expect(result.onboarding).toEqual({ count: 8, limit: 10, level: 'warning' });
  });

  it('uses the configured limit', async () => {
    db.platformEmbeddedSignupWeek.mockResolvedValueOnce(8);
    const result = await loadWhatsAppAccounts({ status: 'all', problem: false, failuresOnly: false }, { META_ONBOARDING_WEEKLY_LIMIT: '200' });
    expect(result).toMatchObject({ truncated: false, onboarding: { count: 8, limit: 200, level: 'ok' } });
  });
});
