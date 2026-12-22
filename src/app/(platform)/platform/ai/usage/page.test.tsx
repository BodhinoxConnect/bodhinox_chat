// Console AI usage and AI prices pages render in every language with real data: totals, splits, tables with a
// CSV button each, the price-missing list and the alert. Billing sees the same numbers with no edit controls;
// Support is told its role cannot open the page.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import type { AiCostAlert, AiUsageReport, AiUsageRow } from '@/lib/platform/ai-usage';
import type { PlatformRole } from '@/lib/platform/permissions';

const A = '11111111-1111-4111-8111-111111111111';
const row = (over: Partial<AiUsageRow>): AiUsageRow => ({ groupKey: 'total', accountId: null, workspaceName: null, planId: null, provider: null,
  model: null, day: null, calls: 4, promptTokens: 900, completionTokens: 100, totalTokens: 1000, costMicroUsd: 2_500_000, unpricedCalls: 1,
  creditQuarters: 8, ...over });
const REPORT: AiUsageReport = {
  range: { from: '2026-11-06', to: '2026-12-05' },
  total: row({}),
  kinds: [row({ groupKey: 'chat' }), row({ groupKey: 'embedding', creditQuarters: 0, costMicroUsd: 3 })],
  keySources: [row({ groupKey: 'platform', creditQuarters: null }), row({ groupKey: 'workspace', creditQuarters: null }),
    row({ groupKey: 'unknown', calls: 0, creditQuarters: null })],
  workspaces: [row({ groupKey: 'workspace', accountId: A, workspaceName: 'Acme Clinic', planId: 'pro' })],
  models: [row({ groupKey: 'chat', provider: 'openrouter', model: 'vendor/model-x', unpricedCalls: 4 })],
  days: [row({ groupKey: 'day', day: '2026-12-05' })],
};
const ALERT: AiCostAlert = { dailyMicroUsd: 1_000_000, updatedBy: 'ops@bodhinox.test', updatedAt: '2026-12-05T00:00:00Z', days: 7,
  workspaces: [{ accountId: A, workspaceName: 'Acme Clinic', planId: 'pro', day: '2026-12-05', costMicroUsd: 2_500_000, calls: 4 }] };
const PRICES = { prices: [{ id: 'p1', provider: 'openai', model: 'text-embedding-3-small', kind: 'embedding', inputMicroUsdPerMtok: 20_000,
  outputMicroUsdPerMtok: 0, effectiveFrom: '2026-11-03T00:00:00Z', source: 'manual' }],
  missing: [{ provider: 'openrouter', model: 'vendor/model-x', kind: 'chat', calls: 4, totalTokens: 1000, lastSeen: '2026-12-05T00:00:00Z' }],
  holds: [{ id: 'h1', provider: 'openrouter', model: 'vendor/model-y', kind: 'chat', currentInput: 125_000, currentOutput: 500_000, proposedInput: 50_000,
    proposedOutput: 500_000, firstSeen: '2026-12-04T00:00:00Z', lastSeen: '2026-12-05T00:00:00Z' }] };

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('../../../_components/platform-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../_components/platform-api')>();
  const data = (path: string) => (path.startsWith('/api/platform/ai/usage/alert') ? ALERT : path.startsWith('/api/platform/ai/usage/prices') ? PRICES
    : path.startsWith('/api/platform/ai/usage') ? REPORT : { plans: [] });
  return { ...actual, usePlatformData: (path: string) => ({ data: data(path), error: null, retry: () => {}, setData: () => {} }) };
});

import en from '../../../../../../messages/en.json';
import es from '../../../../../../messages/es.json';
import hi from '../../../../../../messages/hi.json';
import ko from '../../../../../../messages/ko.json';
import pt from '../../../../../../messages/pt.json';
import { PlatformRoleProvider } from '../../../_components/platform-role';
import UsagePage from './page';
import PricesPage from '../prices/page';

const render = (page: React.ReactElement, role: PlatformRole, locale = 'en', messages: object = en) => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC" onError={(e) => { throw e; }}>
    <PlatformRoleProvider role={role}>{page}</PlatformRoleProvider>
  </NextIntlClientProvider>,
);

describe('AI usage and cost page', () => {
  it('shows totals, splits, every table with its CSV button, and the alert editor for a super admin', () => {
    const html = render(<UsagePage />, 'super_admin');
    expect(html).toContain('AI usage and cost');
    expect(html).toContain('$2.50');
    for (const group of ['kind', 'key_source', 'workspace', 'model', 'day']) expect(html).toContain(`data-testid="ai-usage-csv-${group}"`);
    expect(html).toContain(`href="/platform/tenants/${A}"`);
    expect(html).toContain('Price missing');
    expect(html).toContain('data-testid="ai-usage-unpriced"');
    // Older rows without a key source are hidden when there are none.
    expect(html).not.toContain('Not recorded (older calls)');
    expect(html).toContain('data-testid="ai-cost-alert-editor"');
  });

  it('is read-only for billing and closed to support', () => {
    const billing = render(<UsagePage />, 'billing');
    expect(billing).toContain('data-testid="ai-usage-csv-workspace"');
    expect(billing).not.toContain('data-testid="ai-cost-alert-editor"');
    expect(render(<UsagePage />, 'support')).toContain('data-testid="platform-forbidden"');
  });

  it('renders in Spanish, Korean and Portuguese with no missing strings', () => {
    for (const [locale, messages] of [['es', es], ['ko', ko], ['pt', pt], ['hi', hi]] as const) {
      expect(() => render(<UsagePage />, 'super_admin', locale, messages)).not.toThrow();
      expect(() => render(<PricesPage />, 'super_admin', locale, messages)).not.toThrow();
    }
  });
});

describe('AI prices page', () => {
  it('lists prices and missing prices with edit controls for a super admin only', () => {
    const admin = render(<PricesPage />, 'super_admin');
    expect(admin).toContain('data-testid="ai-prices-missing"');
    expect(admin).toContain('vendor/model-x');
    expect(admin).toContain('text-embedding-3-small');
    expect(admin).toContain('data-testid="ai-price-editor"');
    const billing = render(<PricesPage />, 'billing');
    expect(billing).toContain('text-embedding-3-small');
    expect(billing).not.toContain('data-testid="ai-price-editor"');
    expect(billing).not.toContain('Set price');
    // The held change with its exact prices: everyone reads it, only a super admin can answer.
    for (const html of [admin, billing]) expect(html).toContain('Now $0.125 in / $0.5 out. OpenRouter: $0.05 in / $0.5 out.');
    for (const html of [admin, billing]) expect(html).toMatch(/Last checked <time dateTime="2026-12-05/);
    expect(admin).toContain('Review');
    expect(billing).not.toContain('Review');
  });
});
