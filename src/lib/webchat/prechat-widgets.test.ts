// v1.2-w5: PATCH prechat_form on the widget library: the server's consent version and history, the
// question fields check and the names-only audit row.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/billing/entitlements', () => ({ assertFeature: vi.fn(), getEntitlements: vi.fn(async () => ({})) }));
vi.mock('@/lib/billing/limits', () => ({ requireItemRoom: vi.fn() }));
import type { TenantTransaction } from '@/lib/db/tenant';
import { MAX_CONSENT_HISTORY, offForm, parsePrechatInput, type PrechatForm } from './prechat';
import { consentVersion, nextPrechatForm, parseWidgetPatch, updateWidget } from './widgets';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const WIDGET = '33333333-3333-4333-8333-333333333333';
const FIELD = '77777777-7777-4777-8777-777777777777';
const form = (text: string, over: Record<string, unknown> = {}) => parsePrechatInput({
  mode: 'before', fields: { name: 'required' }, consent: { enabled: true, text, policy_url: null }, ...over })!;

describe('nextPrechatForm', () => {
  it('gives each wording its own version and keeps the one it replaces', () => {
    const first = nextPrechatForm(offForm(), form('One'));
    expect(first.consent.version).toMatch(/^v[0-9a-f]{12}$/);
    expect(first.consent.version).toBe(consentVersion('One', null));
    expect(consentVersion('One', 'https://example.com/')).not.toBe(first.consent.version);
    expect(first.consent_history).toEqual([]);
    const second = nextPrechatForm(first, form('Two'), new Date('2027-02-08T00:00:00Z'));
    expect(second.consent_history).toEqual([{ version: first.consent.version, text: 'One', policy_url: null, replaced_at: '2027-02-08T00:00:00.000Z' }]);
    // The same wording again: no new version. Back to an earlier one: it leaves the history.
    expect(nextPrechatForm(second, form('Two', { starters: ['Hi'] })).consent_history).toEqual(second.consent_history);
    expect(nextPrechatForm(second, form('One')).consent_history.map((h) => h.text)).toEqual(['Two']);
  });

  it('keeps at most ten wordings and stays under the column limit', () => {
    let current: PrechatForm = offForm();
    for (let i = 0; i < 14; i += 1) current = nextPrechatForm(current, form(`Text ${i}`));
    expect(current.consent_history).toHaveLength(MAX_CONSENT_HISTORY);
    expect(current.consent_history[0].text).toBe('Text 12');
    for (let i = 0; i < 14; i += 1) current = nextPrechatForm(current, form(`${i}${'\uac00'.repeat(490)}`));
    expect(Buffer.byteLength(JSON.stringify(current), 'utf8')).toBeLessThanOrEqual(14_000);
    expect(current.consent_history.length).toBeGreaterThan(3);
  });
});

describe('updateWidget prechat_form', () => {
  function fakeTx(fields: { id: string; field_type: string }[]) {
    const executed: unknown[][] = [];
    const row = { id: WIDGET, name: 'Main', public_key: 'wk_x', enabled: true, allowed_domains: [], created_at: 'x', updated_at: 'x',
      settings: {}, appearance: {}, display_rules: {}, prechat_form: {} };
    const tx = {
      $queryRaw: async (sql: { sql: string; values: unknown[] }) => {
        if (sql.sql.includes('FROM custom_fields')) { expect(sql.values).toContain(ACCOUNT); return fields; }
        if (sql.sql.startsWith('UPDATE web_widgets')) { executed.push(['update', ...sql.values]); return [row]; }
        return [row];
      },
      $executeRaw: async (sql: { sql: string; values: unknown[] }) => { executed.push(['audit', ...sql.values]); return 1; },
    } as unknown as TenantTransaction;
    return { tx, executed };
  }
  const question = { questions: [{ id: 'q1', label: 'Which?', field_id: FIELD, required: true }] };
  const save = (tx: TenantTransaction, patch: unknown) => updateWidget(tx, { accountId: ACCOUNT, userId: ACCOUNT }, WIDGET, parseWidgetPatch(patch));

  it('stores the form and audits the field name only', async () => {
    const { tx, executed } = fakeTx([{ id: FIELD, field_type: 'text' }]);
    await save(tx, { prechat_form: form('Secret wording', question) });
    const json = executed[0].find((v) => typeof v === 'string' && v.startsWith('{')) as string;
    expect(JSON.parse(json).consent.version).toBe(consentVersion('Secret wording', null));
    const audit = JSON.stringify(executed[1]);
    expect(audit).toContain('prechat_form');
    expect(audit).not.toContain('Secret wording');
  });

  it('refuses a field that is missing here or is not text, and a malformed form', async () => {
    for (const fields of [[], [{ id: FIELD, field_type: 'number' }]]) {
      const { tx, executed } = fakeTx(fields);
      await expect(save(tx, { prechat_form: form('x', question) })).rejects.toMatchObject({ code: 'invalid_request' });
      expect(executed).toEqual([]);
    }
    expect(() => parseWidgetPatch({ prechat_form: { mode: 'before' } })).toThrow('invalid_request');
    expect(() => parseWidgetPatch({ prechat_form: null })).toThrow('invalid_request');
  });
});
