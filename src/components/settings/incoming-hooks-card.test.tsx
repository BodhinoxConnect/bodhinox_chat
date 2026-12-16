// Incoming webhook links in Settings: every reason reads in plain words in every language, the form maps to the API
// and back, the address is shown only from a create or renew answer, and nothing shows while the switch is off.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), usePathname: () => '/settings', useSearchParams: () => new URLSearchParams(),
}));

import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { HOOK_REASONS, HOOK_STATUSES } from '@/lib/integrations/incoming-hooks/config';
import { parseMapping } from '@/lib/integrations/incoming-hooks/mapping';
import type { HookReceipt, HookRow } from '@/lib/integrations/incoming-hooks/store';
import { HookAddress, HookReceiptRows, HookTestResult, toConfig, toDraft } from './incoming-hooks-card';
import { IntegrationsSection } from './integrations-section';

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8'));
const render = (node: React.ReactNode, locale = 'en') => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const receipt = (over: Partial<HookReceipt>): HookReceipt => ({
  id: 'r1', status: 'skipped', reason: null, consent: null, contact_id: null, received_at: '2026-12-16T10:00:00.000Z', settled_at: null, ...over,
});

afterEach(() => vi.unstubAllEnvs());

describe('incoming webhook links card', () => {
  it.each(['en', 'es', 'ko', 'pt', 'hi'])('has words for every status and reason (%s)', (locale) => {
    const text = messages(locale).IncomingHooks;
    const html = render(<HookReceiptRows receipts={[
      ...HOOK_REASONS.map((reason) => receipt({ id: reason, reason })), ...HOOK_STATUSES.map((status) => receipt({ id: status, status })),
    ]} />, locale).replaceAll('&#x27;', "'");
    for (const reason of HOOK_REASONS) expect(html).toContain(text.reasons[reason]);
    for (const status of HOOK_STATUSES) expect(html).toContain(text.statuses[status]);
  });

  it('links a receipt to its contact and shows the address with a copy-now note', () => {
    expect(render(<HookReceiptRows receipts={[receipt({ contact_id: 'c1' })]} />)).toContain('/contacts?contact=c1');
    const html = render(<HookAddress url="https://crm.test/api/hooks/in/bhk_x" />);
    expect(html).toContain('https://crm.test/api/hooks/in/bhk_x');
    expect(html).toContain('not shown again');
  });

  it('turns the form into settings the API accepts, and back', () => {
    const draft = {
      ...toDraft(), name: 'Leads', action: 'send_template' as const, templateKey: 'welcome|en', country: '+91',
      consentPath: 'ok', consentValues: 'Yes, agreed', variables: { 1: 'name', 2: 'old' }, customFields: [{ field_id: '', path: 'x' }],
    };
    const config = toConfig(draft, 1);
    expect(config).toMatchObject({
      template_name: 'welcome', template_language: 'en', flow_id: null, default_country_code: '91', hourly_cap: 500,
      mapping: { phone: 'phone', name: 'name', email: 'email', consent: { path: 'ok', truthy: ['Yes', 'agreed'] }, variables: { 1: 'name' } },
    });
    expect(config.mapping).not.toHaveProperty('custom_fields');
    expect(() => parseMapping(config.mapping)).not.toThrow();
    const back = toDraft({ id: 'h', ...config, whatsapp_config_id: null } as unknown as HookRow);
    expect(back).toMatchObject({ id: 'h', templateKey: 'welcome|en', country: '91', consentPath: 'ok', variables: { 1: 'name' } });
  });

  it('says why a real post would be skipped', () => {
    const html = render(<HookTestResult result={{ phone: null, name: null, email: null, consent: null, variables: [], would: 'skip', reason: 'no_phone' }} />);
    expect(html).toContain('A real post would be skipped');
    expect(html).toContain('No phone number was found');
  });

  it('adds the tile and the card to Integrations only while the build switch is on', () => {
    const section = () => render(<ConfirmProvider><IntegrationsSection onOpenApi={() => {}} /></ConfirmProvider>);
    expect(section()).not.toMatch(/incomingHooks|Incoming webhook/);
    vi.stubEnv('NEXT_PUBLIC_INCOMING_HOOKS_ENABLED', 'true');
    const html = section();
    expect(html).toContain('data-integration="incomingHooks"');
    expect(html).toContain('id="integration-incomingHooks"');
  });
});
