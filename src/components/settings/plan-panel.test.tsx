import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import { FEATURES, LIMITS } from '@/lib/billing/entitlements-catalogue';
import en from '../../../messages/en.json';

// The plan as the workspace's plan read returns it: API access off, everything else on, no limits.
vi.mock('@/lib/billing/client', async (original) => ({
  ...(await original<typeof import('@/lib/billing/client')>()),
  usePlanState: () => ({
    plan: {
      planId: 'basic', planName: 'Starter', overridden: { features: [], limits: [] }, usage: {},
      features: Object.fromEntries(FEATURES.map((f) => [f, f !== 'api_access'])),
      limits: Object.fromEntries(LIMITS.map((k) => [k, null])),
    },
    reload: () => {},
  }),
}));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { PlanPanel } from './plan-panel';

describe('PlanPanel', () => {
  it('says in words, for screen readers, whether each feature is included (the icons are decorative)', () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={en} onError={() => {}}><PlanPanel /></NextIntlClientProvider>,
    );
    expect(html.match(/<span class="sr-only">, (?:<!-- -->)?Not included<\/span>/g)).toHaveLength(1);
    expect(html.match(/<span class="sr-only">, (?:<!-- -->)?Included<\/span>/g)).toHaveLength(FEATURES.length - 1);
  });
});
