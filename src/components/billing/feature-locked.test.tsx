import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import { FEATURES, LIMITS, type Feature, type PlanTermsView } from '@/lib/billing/entitlements-catalogue';
import { lowestPlanWith } from '@/lib/billing/client';
import en from '../../../messages/en.json';
import { FeatureLockedView } from './feature-locked';

const terms = (id: string, on: Feature[]): PlanTermsView => ({
  id, name: id,
  features: Object.fromEntries(FEATURES.map((f) => [f, on.includes(f)])) as PlanTermsView['features'],
  limits: Object.fromEntries(LIMITS.map((k) => [k, null])) as PlanTermsView['limits'],
});

const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} onError={() => {}}>{node}</NextIntlClientProvider>,
);

describe('lowestPlanWith', () => {
  it('picks the first plan in catalogue order whose features include the key', () => {
    const plans = [terms('basic', ['broadcasts']), terms('pro', ['broadcasts', 'api_access']), terms('scale', ['api_access', 'audit_log'])];
    expect(lowestPlanWith(plans, 'api_access')).toBe('pro');
    expect(lowestPlanWith(plans, 'audit_log')).toBe('scale');
    expect(lowestPlanWith(plans, 'storefront')).toBeNull();
    expect(lowestPlanWith(null, 'api_access')).toBeNull();
  });
});

describe('FeatureLockedView', () => {
  it('names the customer plan that includes the feature and offers the upgrade to owners and admins', () => {
    const html = render(<FeatureLockedView feature="api_access" planId="pro" canUpgrade />);
    expect(html).toContain('Included in Growth and above.');
    expect(html).not.toContain('>pro<');
    expect(html).toContain('href="/settings?tab=plan"');
    expect(html).not.toContain('Ask your workspace owner or admin');
  });

  it('falls back to the plain wording when the plan is unknown', () => {
    const html = render(<FeatureLockedView feature="api_access" planId={null} canUpgrade />);
    expect(html).not.toContain('Included in');
    expect(html).toContain('Upgrade your plan to use it.');
  });

  it('asks members who cannot change the plan to ask an owner or admin, with no upgrade button', () => {
    const html = render(<FeatureLockedView feature="appointments" planId="basic" canUpgrade={false} />);
    expect(html).toContain('Included in Starter and above.');
    expect(html).toContain('Ask your workspace owner or admin to upgrade.');
    expect(html).not.toContain('href="/settings?tab=plan"');
  });

  it('as a notice, says existing work stays', () => {
    const html = render(<FeatureLockedView feature="appointments" planId="basic" canUpgrade notice />);
    expect(html).toContain('role="status"');
    expect(html).toContain('What you already have stays here');
  });
});
