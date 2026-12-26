// v2.3-b: who can open the SMS wizard: nobody while the switch is off, and only a member who may send campaigns, with SMS in the plan.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ can: true, feature: true, plan: true, templates: true }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(), notFound: () => { throw new Error('404'); },
}));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ profileLoading: false }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: (_action: string, area?: string) => h.can && (area !== 'templates' || h.templates) }));
vi.mock('@/hooks/use-feature', () => ({ useFeature: (feature: string) => feature !== 'campaigns.send' || h.feature }));
vi.mock('@/lib/billing/client', () => ({ usePlan: () => null, planAllows: () => h.plan, useLowestPlanWith: () => null }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }));

import en from '../../../../messages/en.json';
import Page from '@/app/(dashboard)/broadcasts/new/sms/page';
import { SmsWizard } from './sms-wizard';

const render = () => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="Asia/Kolkata" messages={en} onError={(error) => { throw error; }}><SmsWizard /></NextIntlClientProvider>,
);
beforeEach(() => { h.can = true; h.feature = true; h.plan = true; vi.unstubAllEnvs(); });

it('is a page only while the switch is on', () => {
  expect(() => Page()).toThrow('404');
  vi.stubEnv('NEXT_PUBLIC_SMS_CAMPAIGNS_ENABLED', 'true');
  expect(() => Page()).not.toThrow();
});
it('opens on the template step for a member who may send campaigns', () => {
  expect(render()).toMatch(/<li aria-current="step"[^>]*>.*?Template/);
});
it('shows no steps without the right to send, or without SMS in the plan', () => {
  h.can = false;
  expect(render()).toContain(en.Campaigns.sms.noAccessTitle);
  // A custom role without the feature that sends campaigns (v3.2-b).
  h.can = true; h.feature = false;
  expect(render()).toContain(en.Campaigns.sms.noAccessTitle);
  h.feature = true; h.templates = false;
  expect(render()).toContain(en.Campaigns.sms.noTemplatesAccessTitle);
  h.templates = true; h.plan = false;
  const locked = render();
  expect(locked).toContain('data-feature="sms"');
  expect(locked).not.toContain('aria-current="step"');
});
