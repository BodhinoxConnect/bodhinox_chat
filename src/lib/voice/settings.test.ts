// ca1-e: which saves of the voice settings need the plan feature, without a database. The rest is proved in
// settings.integration.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ created: 1, calls: false, enabled: false, plan: vi.fn(), writes: [] as string[] }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: (_ctx: unknown, work: (tx: unknown) => unknown) => work({
    $executeRaw: async (sql: TemplateStringsArray) => { h.writes.push(sql.join('?')); return sql[0].startsWith('INSERT INTO voice_settings') ? h.created : 1; },
    $queryRaw: async (sql: TemplateStringsArray) => {
      const text = sql.join('?');
      if (text.includes('FROM voice_calls')) return [{ present: h.calls }];
      if (text.includes('FOR UPDATE')) return [{ enabled: h.enabled, recording_mode: 'on', consent_confirmed_at: null }];
      return [];
    },
  }),
}));
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...await original<typeof import('@/lib/billing/entitlements')>(), getEntitlements: async () => ({ features: {} }), requireFeature: h.plan,
}));

import { saveVoiceSettings } from './settings';

const admin = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'admin' as const };
const save = (enabled: boolean) => saveVoiceSettings(admin, { enabled, recording_mode: 'on', retention_days: 30, default_max_call_seconds: 300, consent_confirmed: true });
const stored = () => h.writes.some((sql) => sql.startsWith('UPDATE voice_settings') || sql.includes('audit_logs'));

describe('saving voice settings without the plan feature', () => {
  beforeEach(() => {
    Object.assign(h, { created: 1, calls: false, enabled: false, writes: [] });
    h.plan.mockRejectedValue(new Error('plan'));
  });

  it('is refused for a workspace that never had voice: a row would show it the hidden screens', async () => {
    await expect(save(false)).rejects.toThrow('plan');
    expect(stored()).toBe(false);
  });

  it('works where there is old voice data, and still cannot turn voice on', async () => {
    h.calls = true;
    await save(false);
    expect(stored()).toBe(true);
    Object.assign(h, { created: 0, calls: false, enabled: true, writes: [] });
    await save(false);
    expect(stored()).toBe(true);
    Object.assign(h, { calls: true, enabled: false });
    await expect(save(true)).rejects.toThrow('plan');
  });
});
