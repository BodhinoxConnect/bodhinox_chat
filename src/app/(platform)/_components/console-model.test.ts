import { describe, expect, it } from 'vitest';
import type { PlatformEntitlements, PlatformOwnerWorkspace } from '@/types/platform';
import {
  changedKeys, fromBytes, hasChanges, inCatalogueOrder, indiaDay, indiaMidnight, intervalMonths, limitValue, liveView, overrideBody, overrideExpired, overrideSummary, ownerStartsOpen,
  parseStateFilter, parseTab, parseView, reasonOk, stageFrom, toBytes, toMinor, withGst, workspaceRank,
} from './console-model';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

const view = (over: Partial<PlatformEntitlements> = {}): PlatformEntitlements => ({
  plan: { id: 'free', name: 'Free', version: 2 },
  features: [
    { key: 'broadcasts', plan: false, override: null, effective: false },
    { key: 'audit_log', plan: false, override: true, effective: true },
  ],
  limits: [
    { key: 'seats', plan: 1, addon: 0, effective: 1, used: 1 },
    { key: 'storage_bytes', plan: GB, addon: 0, override: 5 * GB, effective: 5 * GB, used: 10 },
    { key: 'contacts', plan: 500, addon: 0, override: null, effective: null, used: 3 },
  ],
  override: { reason: 'pilot', setByEmail: 'admin@example.invalid', updatedAt: '2026-12-01T00:00:00Z', expiresAt: null },
  ...over,
});

describe('console URL state', () => {
  it('reads the Subscribers view, owner view by default', () => {
    expect(parseView(null)).toBe('owners');
    expect(parseView('owners')).toBe('owners');
    expect(parseView('workspaces')).toBe('workspaces');
    expect(parseView('anything')).toBe('owners');
  });

  it('ignores an unknown ?state= on the workspace list', () => {
    expect(parseStateFilter('trial')).toBe('trial');
    expect(parseStateFilter('admin_suspended')).toBe('admin_suspended');
    expect(parseStateFilter('bogus')).toBe('');
    expect(parseStateFilter(null)).toBe('');
  });

  it('reads the workspace tab, Overview by default', () => {
    expect(parseTab(null)).toBe('overview');
    expect(parseTab('plan')).toBe('plan');
    expect(parseTab('controls')).toBe('controls');
    expect(parseTab('PLAN')).toBe('overview');
    expect(parseTab('__proto__')).toBe('overview');
  });
});

describe('owner rows', () => {
  const ws = (isMain: boolean) => ({ isMain }) as PlatformOwnerWorkspace;
  it('shows one workspace inline and keeps several behind the row', () => {
    expect(ownerStartsOpen({ workspaces: [ws(true)] })).toBe(true);
    expect(ownerStartsOpen({ workspaces: [ws(true), ws(false)] })).toBe(false);
  });
  it('labels the oldest workspace Main and the others Additional', () => {
    expect(workspaceRank(ws(true))).toBe('main');
    expect(workspaceRank(ws(false))).toBe('additional');
  });
});

describe('byte limits', () => {
  it('converts GB and MB to bytes, decimals allowed', () => {
    expect(toBytes('5', 'GB')).toBe(5 * GB);
    expect(toBytes('1.5', 'GB')).toBe(1.5 * GB);
    expect(toBytes('512', 'MB')).toBe(512 * MB);
    expect(toBytes('0', 'MB')).toBe(0);
    expect(toBytes('-1', 'GB')).toBeNull();
    expect(toBytes('1e3', 'GB')).toBeNull();
    expect(toBytes('', 'GB')).toBeNull();
  });
  it('shows stored bytes in whole GB when it divides, else MB', () => {
    expect(fromBytes(5 * GB)).toEqual({ value: '5', unit: 'GB' });
    expect(fromBytes(512 * MB)).toEqual({ value: '512', unit: 'MB' });
    expect(fromBytes(0)).toEqual({ value: '0', unit: 'MB' });
  });
});

describe('staged overrides', () => {
  it('starts from the stored set and builds the same body back', () => {
    const v = view();
    const staged = stageFrom(v);
    expect(staged.features).toEqual({ broadcasts: null, audit_log: true });
    expect(staged.limits.seats.mode).toBe('none');
    expect(staged.limits.storage_bytes).toEqual({ mode: 'number', value: '5', unit: 'GB' });
    expect(staged.limits.contacts.mode).toBe('unlimited');
    expect(hasChanges(v, staged)).toBe(false);
    expect(changedKeys(v, staged).size).toBe(0);
    expect(overrideBody(staged, null, '  pilot  ')).toEqual({
      features: { audit_log: true },
      limits: { storage_bytes: 5 * GB, contacts: null },
      expiresAt: null,
      reason: 'pilot',
    });
  });

  it('sends the whole override set with a staged unlock, lock and limit', () => {
    const v = view();
    const staged = stageFrom(v);
    staged.features.broadcasts = true;
    staged.features.audit_log = null;
    staged.limits.seats = { mode: 'number', value: '3', unit: 'GB' };
    staged.limits.storage_bytes = { mode: 'number', value: '750', unit: 'MB' };
    staged.limits.contacts = { mode: 'none', value: '', unit: 'GB' };
    expect(hasChanges(v, staged)).toBe(true);
    expect([...changedKeys(v, staged)].sort()).toEqual(['audit_log', 'broadcasts', 'contacts', 'seats', 'storage_bytes']);
    expect(overrideBody(staged, '2027-01-31T18:29:59.000Z', 'trial of campaigns')).toEqual({
      features: { broadcasts: true },
      limits: { seats: 3, storage_bytes: 750 * MB },
      expiresAt: '2027-01-31T18:29:59.000Z',
      reason: 'trial of campaigns',
    });
  });

  it('refuses a number that is not a whole count', () => {
    const staged = stageFrom(view());
    staged.limits.seats = { mode: 'number', value: '2.5', unit: 'GB' };
    expect(limitValue('seats', staged.limits.seats)).toBe('invalid');
    expect(overrideBody(staged, null, 'reason')).toBeNull();
    staged.limits.seats = { mode: 'number', value: '', unit: 'GB' };
    expect(overrideBody(staged, null, 'reason')).toBeNull();
  });

  it('removes everything with two empty objects', () => {
    expect(overrideBody('remove', '2027-01-01T00:00:00Z', ' done ')).toEqual({ features: {}, limits: {}, expiresAt: null, reason: 'done' });
  });

  it('marks an override with no stored set as unchanged until something is staged', () => {
    const v = view({
      features: [{ key: 'broadcasts', plan: false, override: null, effective: false }],
      limits: [{ key: 'seats', plan: 1, addon: 0, effective: 1, used: 0 }],
      override: null,
    });
    const staged = stageFrom(v);
    expect(hasChanges(v, staged)).toBe(false);
    staged.features.broadcasts = false;
    expect(hasChanges(v, staged)).toBe(true);
    expect(overrideBody(staged, null, 'lock it')?.features).toEqual({ broadcasts: false });
  });

  it('starts an expired override from an empty set and never sends the expired values again', () => {
    const now = Date.parse('2026-12-05T00:00:00Z');
    const v = liveView(view({ override: { reason: 'pilot', setByEmail: 'a@example.invalid', updatedAt: '2026-10-01T00:00:00Z', expiresAt: '2026-11-30T00:00:00Z' } }), now);
    expect(v.features.every((f) => f.override === null)).toBe(true);
    expect(v.limits.every((l) => !Object.hasOwn(l, 'override'))).toBe(true);
    const staged = stageFrom(v);
    expect(staged.features).toEqual({ broadcasts: null, audit_log: null });
    expect(Object.values(staged.limits).every((d) => d.mode === 'none')).toBe(true);
    // Nothing staged: no unsaved change, and a save would send an empty set.
    expect(hasChanges(v, staged)).toBe(false);
    expect(overrideBody(staged, null, 'renew')).toEqual({ features: {}, limits: {}, expiresAt: null, reason: 'renew' });
    // Re-adding one feature sends only that one.
    staged.features.broadcasts = true;
    expect(hasChanges(v, staged)).toBe(true);
    expect([...changedKeys(v, staged)]).toEqual(['broadcasts']);
    expect(overrideBody(staged, null, 'renew')).toEqual({ features: { broadcasts: true }, limits: {}, expiresAt: null, reason: 'renew' });
  });

  it('keeps a live override as stored', () => {
    const now = Date.parse('2026-12-05T00:00:00Z');
    const live = view({ override: { reason: 'pilot', setByEmail: 'a@example.invalid', updatedAt: '2026-10-01T00:00:00Z', expiresAt: '2027-01-31T00:00:00Z' } });
    expect(liveView(live, now)).toBe(live);
    const none = view({ override: null });
    expect(liveView(none, now)).toBe(none);
  });

  it('checks the reason length and expiry', () => {
    expect(reasonOk('ab')).toBe(false);
    expect(reasonOk('  abc  ')).toBe(true);
    expect(reasonOk('x'.repeat(501))).toBe(false);
    expect(overrideExpired(null)).toBe(false);
    expect(overrideExpired('2026-01-01T00:00:00Z', Date.parse('2026-06-01'))).toBe(true);
    expect(overrideExpired('2027-01-01T00:00:00Z', Date.parse('2026-06-01'))).toBe(false);
  });
});

describe('limit order and payments', () => {
  it('lists limits in the catalogue order, unknown keys last', () => {
    const rows = [{ key: 'storage_bytes' }, { key: 'zz_new' }, { key: 'contacts' }, { key: 'seats' }];
    expect(inCatalogueOrder(rows).map((r) => r.key)).toEqual(['seats', 'storage_bytes', 'contacts', 'zz_new']);
  });

  it('turns rupees into paise', () => {
    expect(toMinor('4999')).toBe(499_900);
    expect(toMinor('4999.5')).toBe(499_950);
    expect(toMinor(' 1,499.99 ')).toBe(149_999);
    expect(toMinor('0.01')).toBe(1);
    expect(toMinor('0')).toBeNull();
    expect(toMinor('12.345')).toBeNull();
    expect(toMinor('-5')).toBeNull();
    expect(toMinor('abc')).toBeNull();
    expect(toMinor('')).toBeNull();
  });

  it('matches the paid-until shortcut to the billing interval', () => {
    expect(intervalMonths('month')).toBe(1);
    expect(intervalMonths('quarter')).toBe(3);
    expect(intervalMonths('year')).toBe(12);
    expect(intervalMonths(null)).toBe(1);
  });
});

describe('plan summary line', () => {
  it('counts what the override changes against the plan; unlimited counts as raised', () => {
    // audit_log turned on; storage raised; contacts made unlimited.
    expect(overrideSummary(view())).toEqual({ unlocked: 1, locked: 0, raised: 2, lowered: 0 });
    expect(overrideSummary(view({
      features: [{ key: 'broadcasts', plan: true, override: false, effective: false }, { key: 'audit_log', plan: true, override: true, effective: true }],
      limits: [{ key: 'seats', plan: 5, addon: 0, override: 2, effective: 2, used: 1 }, { key: 'contacts', plan: null, addon: 0, override: 100, effective: 100, used: 3 }],
    }))).toEqual({ unlocked: 0, locked: 1, raised: 0, lowered: 2 });
  });

  it('counts nothing once the override has expired', () => {
    const expired = view({ override: { reason: 'pilot', setByEmail: 'a@example.invalid', updatedAt: '2026-12-01T00:00:00Z', expiresAt: '2026-12-02T00:00:00Z' } });
    expect(overrideSummary(liveView(expired, Date.parse('2026-12-03T00:00:00Z')))).toEqual({ unlocked: 0, locked: 0, raised: 0, lowered: 0 });
  });

  it('accepts the no-subscription state as its own filter', () => {
    expect(parseStateFilter('legacy')).toBe('legacy');
    expect(parseStateFilter('none')).toBe('');
  });
});

describe('calling balance (ca3-a)', () => {
  it('typed rupees become the same whole paise, for every paisa up to 1,000 rupees and for large amounts', () => {
    for (let paise = 1; paise <= 100_000; paise++) {
      const typed = `${Math.floor(paise / 100)}.${String(paise % 100).padStart(2, '0')}`;
      if (toMinor(typed) !== paise) expect([typed, toMinor(typed)]).toEqual([typed, paise]);
    }
    expect(toMinor('99999999.99')).toBe(9_999_999_999);
    expect(toMinor('1,00,000')).toBe(10_000_000);
    for (const wrong of ['', '0', '-5', '1.005', '1e3', '₹5', '5 rupees']) expect(toMinor(wrong)).toBeNull();
  });

  it('adds the GST of the top-up to a part of it, exactly, also where the product is larger than a safe number', () => {
    const topup = { creditPaise: 10_000_000, chargePaise: 11_800_000 };
    expect(withGst(25_000, topup)).toBe(29_500);
    expect(withGst(9_999_900, topup)).toBe(11_799_882);
    expect(withGst(999_999_999_900, { creditPaise: 1_000_000_000_000, chargePaise: 1_180_000_000_000 })).toBe(1_179_999_999_882);
  });

  it('a day is a day in India', () => {
    expect(indiaDay(Date.parse('2026-12-25T18:29:59Z'))).toBe('2026-12-25');
    expect(indiaDay(Date.parse('2026-12-25T18:30:00Z'))).toBe('2026-12-26');
    expect(indiaMidnight('2026-12-26')).toBe('2026-12-25T18:30:00.000Z');
  });
});
