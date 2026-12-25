import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import { FEATURE_GROUPS, FEATURES, LIMITS, SWITCHED_PLAN_KEYS, type Feature, type LimitKey, type PlanTermsView } from '@/lib/billing/entitlements-catalogue';
import { PlanPicker } from '@/components/settings/billing/plan-picker';
import en from '../../../messages/en.json';
import { PlanComparison, PlanIncludes } from './plan-includes';
import { withoutSwitchedPlanKeys } from '@/lib/webchat/plan-keys';

const terms = (id: string, on: Feature[], limits: Partial<Record<LimitKey, number | null>>): PlanTermsView => ({
  id, name: id[0].toUpperCase() + id.slice(1),
  features: Object.fromEntries(FEATURES.map((f) => [f, on.includes(f)])) as PlanTermsView['features'],
  limits: Object.fromEntries(LIMITS.map((k) => [k, limits[k] ?? null])) as PlanTermsView['limits'],
});

// Deliberately not the migration's values: what is shown must come from the rows passed in.
const basic = terms('basic', ['broadcasts', 'ai_assistant'], { seats: 3, whatsapp_numbers: 1, contacts: 2500, storage_bytes: 1536 * 1024 * 1024 });
const pro = terms('pro', ['broadcasts', 'ai_assistant', 'api_access'], { seats: 7 });

const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} onError={() => {}}>{node}</NextIntlClientProvider>,
);

describe('PlanIncludes', () => {
  it('shows the headline counts and only the included features, from the plan row', () => {
    const html = render(<PlanIncludes plan={basic} />);
    expect(html).toMatch(/headline-basic-seats".*?>Team members<.*?>3</);
    expect(html).toMatch(/headline-basic-contacts".*?>2,500</);
    expect(html).toMatch(/headline-basic-storage_bytes".*?>1\.5 GB</);
    // Null = unlimited.
    expect(html).toMatch(/headline-basic-instagram_accounts".*?>Unlimited</);
    expect(html).toContain('data-testid="includes-basic-broadcasts"');
    expect(html).toContain('AI replies and AI agents');
    expect(html).not.toContain('includes-basic-api_access');
  });
});

describe('PlanComparison', () => {
  it('lists every feature by group with each plan in its own column', () => {
    const html = render(<PlanComparison plans={[basic, pro]} />);
    for (const feature of FEATURES) {
      expect(html, feature).toContain(`data-testid="compare-basic-${feature}"`);
      expect(html, feature).toContain(`data-testid="compare-pro-${feature}"`);
    }
    expect(html).toMatch(/compare-basic-api_access" data-included="no"/);
    expect(html).toMatch(/compare-pro-api_access" data-included="yes"/);
    expect(html).toContain('>Developers<');
    expect(html).toContain('>Pro<');
    // A group heading spans the row; it is not a column-group header.
    expect(html).not.toContain('scope="colgroup"');
  });

  it('renders nothing without plans', () => {
    expect(render(<PlanComparison plans={[]} />)).toBe('');
  });
});

describe('PlanPicker', () => {
  it('shows what each priced plan includes under its price', () => {
    const html = render(
      <PlanPicker
        prices={[{ plan: 'basic', interval: 'month', currency: 'INR', amountMinor: 99900 }, { plan: 'pro', interval: 'month', currency: 'INR', amountMinor: 199900 }]}
        plans={[basic, pro]} subscription={null} canManage busyPlan={null} onChoose={() => {}}
      />,
    );
    expect(html).toContain('data-testid="plan-includes-basic"');
    expect(html).toContain('data-testid="plan-includes-pro"');
    expect(html).toMatch(/headline-pro-seats".*?>7</);
    expect(html).toContain('data-testid="includes-pro-api_access"');
  });

  it('still shows prices when the plan rows are not available', () => {
    const html = render(
      <PlanPicker prices={[{ plan: 'basic', interval: 'month', currency: 'INR', amountMinor: 99900 }]}
        subscription={null} canManage busyPlan={null} onChoose={() => {}} />,
    );
    expect(html).not.toContain('plan-includes-');
    expect(html).toContain('999');
  });
});

describe('PlanComparison with the website chat switch (V1.2)', () => {
  const ids = (html: string) => [...html.matchAll(/data-testid="(compare-[^"]+)"/g)].map((m) => m[1]);

  it('shows exactly the pre-V1.2 rows when the catalogue left web_chat out (switch off)', () => {
    const plans = [basic, pro].map((p) => withoutSwitchedPlanKeys(p, {}));
    const html = render(<PlanComparison plans={plans} />);
    expect(html).not.toContain('web_chat');
    expect(html).not.toContain('Website chat');
    // The row list is the one before V1.2: every grouped feature but web_chat, in group order.
    const before = FEATURE_GROUPS.flatMap((g) => g.features as readonly Feature[]).filter((f) => !(SWITCHED_PLAN_KEYS.features as readonly string[]).includes(f));
    expect(ids(html)).toEqual(before.flatMap((f) => [`compare-basic-${f}`, `compare-pro-${f}`]));
  });

  it('shows the Website chat row when the catalogue carries the key (switch on)', () => {
    const html = render(<PlanComparison plans={[basic, pro].map((p) => withoutSwitchedPlanKeys(p, { WEBCHAT_ENABLED: 'true' }))} />);
    expect(html).toContain('data-testid="compare-basic-web_chat"');
    expect(html).toContain('>Website chat<');
    expect(html).not.toContain('voice_agent');
  });

  it('shows the AI calling row only while its own switch is on (ca1-a)', () => {
    const html = render(<PlanComparison plans={[basic, terms('scale', ['voice_agent'], {})].map((p) => withoutSwitchedPlanKeys(p, { VOICE_AGENT_ENABLED: 'true' }))} />);
    expect(html).toMatch(/compare-basic-voice_agent" data-included="no"/);
    expect(html).toMatch(/compare-scale-voice_agent" data-included="yes"/);
    expect(html).toContain('>AI calling<');
    expect(html).not.toContain('web_chat');
  });
});
