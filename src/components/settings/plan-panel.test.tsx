import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import { FEATURES, LIMITS, SWITCHED_PLAN_KEYS } from '@/lib/billing/entitlements-catalogue';
import en from '../../../messages/en.json';

// The plan as the workspace's plan read returns it: API access off, everything else on, no limits.
// h.env holds the switches the route stripped the payload with (plan-keys.ts).
const h = vi.hoisted(() => ({ env: { WEBCHAT_ENABLED: 'true', SHOP_WHITE_LABEL_ENABLED: 'true', LINK_PAGE_V2_ENABLED: 'true', VOICE_AGENT_ENABLED: 'true' } as Record<string, string | undefined> }));
vi.mock('@/lib/billing/client', async (original) => {
  const { withoutSwitchedPlanKeys } = await import('@/lib/webchat/plan-keys');
  return {
    ...(await original<typeof import('@/lib/billing/client')>()),
    usePlanState: () => ({
      plan: withoutSwitchedPlanKeys({
        planId: 'basic', planName: 'Starter', overridden: { features: [], limits: [] }, usage: {},
        features: Object.fromEntries(FEATURES.map((f) => [f, f !== 'api_access'])),
        limits: Object.fromEntries(LIMITS.map((k) => [k, null])),
      }, h.env),
      reload: () => {},
    }),
  };
});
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

describe('PlanPanel with the website chat switch (V1.2)', () => {
  const render = () => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} onError={() => {}}><PlanPanel /></NextIntlClientProvider>,
  );

  it('shows exactly the pre-V1.2 rows while the payload leaves web_chat out (switch off)', () => {
    h.env = {};
    const html = render();
    expect(html).not.toContain('Website chat');
    expect(html.match(/<span class="sr-only">, (?:<!-- -->)?(?:Not included|Included)<\/span>/g)).toHaveLength(FEATURES.length - SWITCHED_PLAN_KEYS.features.length);
    expect(html).not.toContain('Bodhinox branding');
    expect(html).not.toContain('AI calling');
    h.env = { WEBCHAT_ENABLED: 'true' };
  });

  it('shows the Website chat row while the payload carries it (switch on)', () => {
    h.env = { WEBCHAT_ENABLED: 'true' };
    expect(render()).toContain('Website chat');
    expect(render()).not.toContain('Shop without Bodhinox branding');
    h.env = { SHOP_WHITE_LABEL_ENABLED: 'true' };
    expect(render()).toContain('Shop without Bodhinox branding');
    expect(render()).not.toContain('Link page: more links');
    expect(render()).not.toContain('Link page without a shop');
    h.env = { LINK_PAGE_V2_ENABLED: 'true' };
    expect(render()).toContain('Link page: more links');
    expect(render()).toContain('Link page without a shop');
    expect(render()).not.toContain('AI calling');
    h.env = { VOICE_AGENT_ENABLED: 'true' };
    expect(render()).toContain('AI calling lines');
    expect(render()).not.toContain('Website chat');
    h.env = { WEBCHAT_ENABLED: 'true', SHOP_WHITE_LABEL_ENABLED: 'true', LINK_PAGE_V2_ENABLED: 'true', VOICE_AGENT_ENABLED: 'true' };
  });
});
