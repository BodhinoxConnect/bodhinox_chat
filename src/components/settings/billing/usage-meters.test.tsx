import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import { LIMITS, type LimitKey } from '@/lib/billing/entitlements-catalogue';
import type { PlanView } from '@/lib/billing/client';
import { UsageMeters } from './usage-meters';
import { withoutSwitchedPlanKeys } from '@/lib/webchat/plan-keys';

const plan = (limits: Partial<Record<LimitKey, number | null>>, usage: Record<string, number>, overridden: LimitKey[] = []): PlanView => ({
  planId: 'basic', planName: 'Basic', features: {} as PlanView['features'],
  limits: Object.fromEntries(LIMITS.map((k) => [k, limits[k] ?? null])) as PlanView['limits'],
  usage, overridden: { features: [], limits: overridden },
});

const render = (view: PlanView) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
    <UsageMeters plan={view} />
  </NextIntlClientProvider>,
);

describe('UsageMeters', () => {
  it('shows contacts, integrations and messages this month, with the policy of each finite limit', () => {
    const html = render(plan({ contacts: 1000, integrations: 2 }, { contacts: 850, integrations: 2, messages_monthly: 120 }));
    for (const key of ['contacts', 'integrations', 'messages_monthly']) expect(html).toContain(`data-testid="meter-${key}"`);
    expect(html).toContain('850 / 1,000');
    expect(html).toContain('Settings.plan.policies.hard_inbound_exempt');
    expect(html).toContain('data-testid="policy-integrations"');
    // Soft, unlimited: shown without a policy line.
    expect(html).not.toContain('data-testid="policy-messages_monthly"');
    expect(html).toContain('data-testid="how-limits-work"');
    expect(html).toContain('Settings.plan.meters.how.inbound');
  });

  it('shows no policy line for an unlimited workspace (every workspace without a subscription), and says so once', () => {
    const html = render(plan({}, { contacts: 50_000 }));
    expect(html).not.toContain('data-testid="policy-');
    expect(html).toContain('50,000');
    expect(html.split('Settings.plan.noLimitNote')).toHaveLength(2);
  });

  it('marks only the limits a platform admin adjusted for this workspace', () => {
    const html = render(plan({ contacts: 5000, segments: 2 }, { contacts: 10 }, ['contacts']));
    expect(html).toContain('data-testid="adjusted-contacts"');
    expect(html).toContain('Settings.plan.adjusted');
    expect(html).not.toContain('data-testid="adjusted-segments"');
    expect(render(plan({ contacts: 5000 }, {}))).not.toContain('Settings.plan.adjusted');
  });
});

describe('UsageMeters with the website chat switch (V1.2)', () => {
  const meters = (html: string) => [...html.matchAll(/data-testid="meter-([a-z_]+)"/g)].map((m) => m[1]);

  it('shows exactly the pre-V1.2 meters when the plan payload left web_widgets out (switch off)', () => {
    const html = render(withoutSwitchedPlanKeys(plan({ web_widgets: 2 }, { web_widgets: 1 }), {}));
    const all = meters(render(plan({}, {})));
    expect(meters(html)).toEqual(all.filter((k) => k !== 'web_widgets' && !k.startsWith('voice_')));
    expect(html).not.toContain('meter-web_widgets');
  });

  it('shows the widget meter when the payload carries it (switch on)', () => {
    const html = render(withoutSwitchedPlanKeys(plan({ web_widgets: 2 }, { web_widgets: 1 }), { WEBCHAT_ENABLED: 'true' }));
    expect(html).toContain('data-testid="meter-web_widgets"');
    expect(html).not.toContain('meter-voice_');
  });

  it('shows the AI calling meters only with the switch and the feature, the minutes as never blocking (ca1-a)', () => {
    const view = (voice_agent: boolean) => ({ ...plan({ voice_lines: 1, voice_minutes_included: 0 }, { voice_lines: 1, voice_minutes_included: 3 }),
      features: { voice_agent } as PlanView['features'] });
    const env = { VOICE_AGENT_ENABLED: 'true' };
    const html = render(withoutSwitchedPlanKeys(view(true), env));
    expect(html).toContain('data-testid="meter-voice_lines"');
    expect(html).toMatch(/data-testid="policy-voice_minutes_included".*?Settings\.plan\.policies\.soft\./);
    // 3 of 0 minutes used is no reached limit; 1 of 1 lines is (one red bar and one text).
    expect(html.match(/Settings\.plan\.meters\.reached/g)).toHaveLength(1);
    expect(html.match(/bg-red-500/g)).toHaveLength(1);
    expect(render(withoutSwitchedPlanKeys(view(false), env))).not.toContain('meter-voice_');
    expect(render(withoutSwitchedPlanKeys(view(true), {}))).not.toContain('meter-voice_');
  });
});
