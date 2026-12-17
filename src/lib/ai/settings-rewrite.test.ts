// v1.3-g: the Polish switch and brand tone in the workspace AI settings, and the two switches in front of it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';

vi.mock('@/lib/auth/permissions', () => ({ can: async () => true }));

import { REWRITE_MAX_CHARS } from './assist/rewrite-rules';
import { FEATURE_BUDGETS } from './feature-budgets';
import { DEFAULT_AI_SETTINGS, FEATURE_PERMISSION, isAiFeatureAvailable, parseSettingsPatch, writeAiSettings } from './settings';
import { featureOf } from './usage-summary';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
function fakeTx(row: object) {
  const audits: string[] = [];
  const queryRaw = vi.fn(async () => [{ ...DEFAULT_AI_SETTINGS, ...row }]);
  const tx = {
    $queryRaw: queryRaw,
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join('?').includes('audit_logs')) audits.push(String(values.at(-1)));
      return 1;
    },
  } as unknown as TenantTransaction;
  return { tx, audits, queryRaw };
}

beforeEach(() => { vi.stubEnv('AI_ENABLED', ''); });
afterEach(() => { vi.unstubAllEnvs(); });

describe('Polish settings', () => {
  it('cannot be saved while the deployment switch is off', () => {
    vi.stubEnv('AI_REWRITE_ENABLED', '');
    expect(parseSettingsPatch({ rewrite_enabled: true, rewrite_brand_tone: 'Warm' })).toBeNull();
    expect(parseSettingsPatch({ summaries_enabled: true, rewrite_enabled: true, rewrite_brand_tone: 5 })).toEqual({ summaries_enabled: true });
  });

  it('are off by default and accept the switch and the tone', () => {
    vi.stubEnv('AI_REWRITE_ENABLED', 'true');
    expect(DEFAULT_AI_SETTINGS).toMatchObject({ rewrite_enabled: false, rewrite_brand_tone: null });
    expect(parseSettingsPatch({ rewrite_enabled: true, rewrite_brand_tone: ' Warm ' })).toEqual({ rewrite_enabled: true, rewrite_brand_tone: 'Warm' });
    expect(parseSettingsPatch({ rewrite_brand_tone: '' })).toEqual({ rewrite_brand_tone: null });
    expect(parseSettingsPatch({ rewrite_enabled: 'yes' })).toBeNull();
    expect(parseSettingsPatch({ rewrite_enabled: true, rewrite_brand_tone: 'x'.repeat(301) })).toBeNull();
  });

  it("audits the tone as 'set' or 'cleared', never its text", async () => {
    const ctx = { accountId: ACCOUNT, userId: ACCOUNT };
    const set = fakeTx({});
    await writeAiSettings(set.tx, ctx, { rewrite_brand_tone: 'Secret wording' });
    expect(set.audits.map((a) => JSON.parse(a))).toEqual([{ rewrite_brand_tone: 'set' }]);
    const cleared = fakeTx({ rewrite_brand_tone: 'Secret wording' });
    await writeAiSettings(cleared.tx, ctx, { rewrite_brand_tone: null });
    expect(cleared.audits.map((a) => JSON.parse(a))).toEqual([{ rewrite_brand_tone: 'cleared' }]);
  });
});

describe('Polish availability', () => {
  const check = (tx: TenantTransaction, feature: 'rewrite' | 'translate') => isAiFeatureAvailable(tx, { accountId: ACCOUNT, role: 'agent' }, feature);

  it('needs the deployment switch, whatever the workspace saved, and makes no query without it', async () => {
    vi.stubEnv('AI_REWRITE_ENABLED', '');
    const { tx, queryRaw } = fakeTx({ rewrite_enabled: true });
    expect(await check(tx, 'rewrite')).toEqual({ ok: false, reason: 'deployment_off' });
    expect(queryRaw).not.toHaveBeenCalled();
    // The other features do not depend on it.
    expect(await check(tx, 'translate')).toEqual({ ok: false, reason: 'feature_off' });
  });

  it('then needs the workspace switch', async () => {
    vi.stubEnv('AI_REWRITE_ENABLED', 'true');
    expect(await check(fakeTx({}).tx, 'rewrite')).toEqual({ ok: false, reason: 'feature_off' });
  });

  it('is an agent feature that counts under helpers, with no conversation text in its budget', () => {
    expect(FEATURE_PERMISSION.rewrite).toBe('ai.assist');
    expect(featureOf('rewrite')).toBe('helpers');
    expect(FEATURE_BUDGETS.rewrite).toEqual({ maxInputChars: 4500, maxOutputTokens: 3000, contextMessages: 0 });
    // A full-length Indic draft (one token or more per character) and its JSON wrapper must fit.
    expect(FEATURE_BUDGETS.rewrite.maxOutputTokens).toBeGreaterThanOrEqual(1.5 * REWRITE_MAX_CHARS);
  });
});
