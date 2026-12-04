import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ADDON_KINDS, ADDON_LIMIT, FEATURE_GROUPS, FEATURES, HEADLINE_LIMITS, LIMIT_POLICIES, LIMIT_POLICY, LIMITS, MONTHLY_LIMITS } from './entitlements-catalogue';

const DIR = resolve('prisma/migrations');
const migrations = readdirSync(DIR).filter((name) => existsSync(resolve(DIR, name, 'migration.sql'))).sort()
  .map((name) => readFileSync(resolve(DIR, name, 'migration.sql'), 'utf8'));
/** The quoted keys of the latest definition of a key-list function (a later migration replaces it). */
const sqlArray = (fn: string) => {
  const pattern = new RegExp(`CREATE (?:OR REPLACE )?FUNCTION ${fn}\\(\\)`);
  const sql = migrations.filter((m) => pattern.test(m)).at(-1) ?? '';
  const body = sql.slice(sql.search(pattern));
  return [...body.slice(0, body.indexOf('$$;')).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
};

describe('plan catalogue', () => {
  it('matches the keys the database accepts for a published plan version', () => {
    expect(sqlArray('crm_plan_feature_keys')).toEqual([...FEATURES]);
    expect(sqlArray('crm_plan_limit_keys')).toEqual([...LIMITS]);
  });

  it('puts every feature in exactly one group, and headline counts are real limits', () => {
    const grouped: string[] = FEATURE_GROUPS.flatMap((group) => [...group.features]);
    expect([...grouped].sort()).toEqual([...FEATURES].sort());
    expect(new Set(grouped).size).toBe(grouped.length);
    expect(new Set(FEATURE_GROUPS.map((group) => group.id)).size).toBe(FEATURE_GROUPS.length);
    for (const key of HEADLINE_LIMITS) expect(LIMITS).toContain(key);
    const doc = readFileSync(resolve('docs/billing-limits.md'), 'utf8');
    for (const feature of FEATURES) expect(doc, feature).toContain(`\`${feature}\``);
  });

  it('gives every limit a documented policy', () => {
    for (const key of LIMITS) expect(LIMIT_POLICIES, key).toContain(LIMIT_POLICY[key]);
    expect(Object.keys(LIMIT_POLICY).sort()).toEqual([...LIMITS].sort());
    expect(LIMIT_POLICY.contacts).toBe('hard_inbound_exempt');
    expect(LIMIT_POLICY.messages_monthly).toBe('hard_campaign');
    expect(LIMIT_POLICY.monthly_active_contacts).toBe('hard_campaign');
    for (const key of MONTHLY_LIMITS) expect(LIMITS).toContain(key);
    const doc = readFileSync(resolve('docs/billing-limits.md'), 'utf8');
    for (const key of LIMITS) expect(doc, key).toContain(`\`${key}\``);
  });

  it('lets the database accept every add-on kind, each raising a known limit', () => {
    const check = migrations.filter((m) => m.includes('add_ons_kind_check')).at(-1) ?? '';
    for (const kind of ADDON_KINDS) {
      expect(check, kind).toContain(`'${kind}'`);
      expect(LIMITS).toContain(ADDON_LIMIT[kind]);
    }
    expect(ADDON_LIMIT.extra_instagram_accounts).toBe('instagram_accounts');
    expect(ADDON_LIMIT.extra_staff).toBe('appointment_staff');
    expect(ADDON_LIMIT.extra_storage).toBe('storage_bytes');
  });
});
