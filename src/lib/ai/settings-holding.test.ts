import { describe, expect, it } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import { DEFAULT_AI_SETTINGS, parseSettingsPatch, writeAiSettings } from './settings';

describe('parseSettingsPatch holding_message', () => {
  it('accepts a valid message (trimmed) and null', () => {
    expect(parseSettingsPatch({ holding_message: ' One moment, please. ' })).toEqual({ holding_message: 'One moment, please.' });
    expect(parseSettingsPatch({ holding_message: null })).toEqual({ holding_message: null });
    expect(parseSettingsPatch({ holding_message: '' })).toEqual({ holding_message: null });
  });

  it('rejects the whole patch for a bad message', () => {
    for (const holding_message of ['x'.repeat(301), 'Hi {{contact.name}}', 7, ['a'], 'bad\u0001'])
      expect(parseSettingsPatch({ summaries_enabled: true, holding_message })).toBeNull();
  });

  it('defaults to no custom message', () => {
    expect(DEFAULT_AI_SETTINGS.holding_message).toBeNull();
  });
});

describe('writeAiSettings holding_message audit', () => {
  function fakeTx(stored: string | null) {
    const audits: string[] = [];
    const tx = {
      $queryRaw: async () => [{ ...DEFAULT_AI_SETTINGS, monthly_token_cap: null, holding_message: stored, updated_at: null }],
      $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (strings.join('?').includes('audit_logs')) audits.push(String(values.at(-1)));
        return 1;
      },
    } as unknown as TenantTransaction;
    return { tx, audits };
  }
  const ctx = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222' };

  it("records 'set' or 'cleared', never the text", async () => {
    const set = fakeTx(null);
    await writeAiSettings(set.tx, ctx, { holding_message: 'Secret wording 555-0100' });
    expect(JSON.parse(set.audits[0])).toEqual({ holding_message: 'set' });
    expect(set.audits[0]).not.toContain('Secret');
    const cleared = fakeTx('Old text');
    await writeAiSettings(cleared.tx, ctx, { holding_message: null });
    expect(JSON.parse(cleared.audits[0])).toEqual({ holding_message: 'cleared' });
  });
});
