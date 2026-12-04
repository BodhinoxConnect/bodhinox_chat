import { describe, expect, it } from 'vitest';
import type { PlatformEntitlements, PlatformOwnerWorkspace } from '@/types/platform';
import {
  changedKeys, fromBytes, hasChanges, limitValue, overrideBody, overrideExpired, ownerStartsOpen, parseTab, parseView, reasonOk, stageFrom,
  toBytes, workspaceRank,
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

  it('checks the reason length and expiry', () => {
    expect(reasonOk('ab')).toBe(false);
    expect(reasonOk('  abc  ')).toBe(true);
    expect(reasonOk('x'.repeat(501))).toBe(false);
    expect(overrideExpired(null)).toBe(false);
    expect(overrideExpired('2026-01-01T00:00:00Z', Date.parse('2026-06-01'))).toBe(true);
    expect(overrideExpired('2027-01-01T00:00:00Z', Date.parse('2026-06-01'))).toBe(false);
  });
});
