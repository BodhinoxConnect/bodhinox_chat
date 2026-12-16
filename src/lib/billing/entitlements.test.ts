import { describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import { entitlementsFromTerms, PlanLimitError, requireRoomFor } from './entitlements';

/** A transaction whose entitlement query returns `limits`; records advisory locks. */
function fakeTx(limits: Record<string, unknown>, name = 'Tiny') {
  const locks: string[] = [];
  const tx = {
    $queryRaw: vi.fn(async () => [{ id: 'tiny', name, features: {}, limits, version_id: null, version: null, addons: {} }]),
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join('?').includes('pg_advisory_xact_lock')) locks.push(String(values[0]));
      return 1;
    }),
  } as unknown as TenantTransaction;
  return { tx, locks };
}

describe('requireRoomFor', () => {
  it('takes no lock and never counts when the limit is unlimited', async () => {
    const { tx, locks } = fakeTx({ contacts: null });
    const count = vi.fn(async () => 1_000_000);
    await requireRoomFor(tx, 'acct', 'contacts', count, 500);
    await requireRoomFor(tx, 'acct', 'integrations', count); // a missing key is unlimited
    expect(locks).toEqual([]);
    expect(count).not.toHaveBeenCalled();
    // One entitlement query per call (plan, add-ons and override together).
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('locks per workspace and key, counts after the lock and checks count + adding', async () => {
    const { tx, locks } = fakeTx({ contacts: 10 });
    await requireRoomFor(tx, 'acct', 'contacts', async () => 7, 3);
    expect(locks).toEqual(['acct:contacts']);
    await expect(requireRoomFor(tx, 'acct', 'contacts', async () => 7, 4)).rejects.toThrow(PlanLimitError);
    await expect(requireRoomFor(tx, 'acct', 'contacts', async () => 10)).rejects.toThrow(/up to 10 contacts/);
  });

  it('never refuses an action that adds nothing, and rejects a negative count', async () => {
    const { tx, locks } = fakeTx({ contacts: 1 });
    await requireRoomFor(tx, 'acct', 'contacts', async () => 50, 0);
    expect(locks).toEqual([]);
    await expect(requireRoomFor(tx, 'acct', 'contacts', async () => 0, -1)).rejects.toThrow();
  });
});

describe('entitlementsFromTerms', () => {
  it('treats missing and null limits as unlimited and adds active add-ons to finite ones; AI packs are spent down, not added to the plan credits', () => {
    const e = entitlementsFromTerms({ planId: 'basic', planName: 'Basic', versionId: 'v', version: 2,
      features: { appointments: true, storefront: 'yes' }, limits: { seats: 3, ai_messages: 100, contacts: null } },
    { extra_seats: 2, ai_messages: 50 });
    expect(e.features.appointments).toBe(true);
    expect(e.features.storefront).toBe(false);
    expect(e.limits).toMatchObject({ seats: 5, ai_messages: 100, contacts: null, integrations: null, messages_monthly: null });
    expect(e.overridden).toEqual({ features: [], limits: [] });
  });
});

describe('entitlementsFromTerms with a per-workspace override', () => {
  const terms = { planId: 'basic', planName: 'Basic', versionId: 'v', version: 2,
    features: { appointments: true, storefront: false }, limits: { seats: 3, segments: 10, contacts: 1000, lists: null } };
  const now = Date.parse('2026-12-04T00:00:00Z');

  it('lets an overridden feature win both ways and leaves the others to the plan', () => {
    const e = entitlementsFromTerms(terms, {}, { features: { appointments: false, storefront: true }, limits: {}, expires_at: null }, now);
    expect(e.features).toMatchObject({ appointments: false, storefront: true, contact_export: false });
    expect(e.overridden).toEqual({ features: ['appointments', 'storefront'], limits: [] });
  });

  it('replaces a limit lower, higher or with unlimited, adds add-ons on top of a finite one, and leaves an absent key to the plan', () => {
    const e = entitlementsFromTerms(terms, { extra_seats: 2 },
      { features: {}, limits: { seats: 10, segments: 2, contacts: null, lists: 5 }, expires_at: '2027-01-01T00:00:00Z' }, now);
    expect(e.limits).toMatchObject({ seats: 12, segments: 2, contacts: null, lists: 5, active_flows: null });
    expect([...e.overridden.limits].sort()).toEqual(['contacts', 'lists', 'seats', 'segments']);
    // Without the override: the plan's own values.
    expect(entitlementsFromTerms(terms, { extra_seats: 2 }).limits).toMatchObject({ seats: 5, segments: 10, contacts: 1000, lists: null });
  });

  it('ignores an expired override, unknown keys and malformed values', () => {
    const expired = entitlementsFromTerms(terms, {}, { features: { storefront: true }, limits: { seats: 99 }, expires_at: '2026-12-03T23:59:59Z' }, now);
    expect(expired.features.storefront).toBe(false);
    expect(expired.limits.seats).toBe(3);
    expect(expired.overridden).toEqual({ features: [], limits: [] });
    const odd = entitlementsFromTerms(terms, {}, { features: { storefront: 'yes', nope: true }, limits: { seats: -1, segments: 1.5, nope: 1 } }, now);
    expect(odd.features.storefront).toBe(false);
    expect(odd.limits).toMatchObject({ seats: 3, segments: 10 });
    expect(odd.overridden).toEqual({ features: [], limits: [] });
  });
});
