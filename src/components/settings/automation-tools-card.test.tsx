// Automation tools in Settings: each tool's link or its "not yet" text, the scopes and address to copy, every language,
// and nothing at all while the route answers 404.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn(), loaded: null as unknown, query: '' }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/auth/client', async (original) => ({ ...(await original<typeof import('@/lib/auth/client')>()), authFetch: h.fetch }));
// Static markup runs no effects, so the section's state is set here; what fills it is loadAutomationTools, tested below.
vi.mock('./automation-tools-card', async (original) => ({ ...(await original<typeof import('./automation-tools-card')>()), useAutomationTools: () => h.loaded }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), usePathname: () => '/settings', useSearchParams: () => new URLSearchParams(h.query),
}));

import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { AUTOMATION_TOOL_IDS, RECOMMENDED_SCOPES, type AutomationToolsData } from '@/lib/integrations/automation-tools/config';
import { AutomationToolsCard, loadAutomationTools } from './automation-tools-card';
import { IntegrationsSection } from './integrations-section';

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8'));
const render = (node: React.ReactNode, locale = 'en') => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const data = (links: Record<string, string> = {}): AutomationToolsData => ({
  tools: AUTOMATION_TOOL_IDS.map((id) => ({ id, url: links[id] ?? null })), apiBaseUrl: 'https://crm.test/api/v1', scopes: RECOMMENDED_SCOPES,
});
const markup = (links?: Record<string, string>, locale?: string) => render(<AutomationToolsCard data={data(links)} onOpenApiKeys={() => {}} />, locale);

describe('automation tools card', () => {
  it('opens a linked tool in a new tab without handing over the page', () => {
    const html = markup(Object.fromEntries(AUTOMATION_TOOL_IDS.map((id) => [id, `https://tools.example.com/${id}`])));
    for (const id of AUTOMATION_TOOL_IDS) expect(html).toMatch(new RegExp(`<a href="https://tools.example.com/${id}" target="_blank" rel="noopener noreferrer"`));
    expect(html.match(/data-automation-tool-state="available"/g)).toHaveLength(7);
    expect(html).not.toContain('coming soon');
  });

  it('shows no link for a tool without one, and what works today', () => {
    const html = markup();
    expect(html).not.toContain('<a ');
    expect(html.match(/Ready-made app coming soon/g)).toHaveLength(3);
    expect(html.match(/Works today with a webhook link/g)).toHaveLength(4);
    for (const scope of RECOMMENDED_SCOPES) expect(html).toContain(`>${scope}</code>`);
    expect(html).toContain('https://crm.test/api/v1');
  });

  it.each(['en', 'es', 'ko', 'pt', 'hi'])('has every text (%s)', (locale) => {
    // The page head and the Integrations row carry the title and what it is for.
    const { tools, copied, copyFailed, open, title, description, ...texts } = messages(locale).AutomationTools;
    const html = markup({ zapier: 'https://tools.example.com' }, locale).replaceAll('&#x27;', "'");
    for (const text of Object.values(texts)) expect(html).toContain(text);
    for (const id of AUTOMATION_TOOL_IDS) {
      expect(html).toContain(tools[id].name);
      expect(html).toContain(tools[id].text);
    }
    expect(html).toContain(open.replace('{tool}', 'Zapier'));
    expect(copied && copyFailed && title && description).toBeTruthy();
  });

  it('reads a 404 (switch off), an error and a failed request as nothing to show', async () => {
    h.fetch.mockResolvedValueOnce(new Response('{"error":"not_found"}', { status: 404 }));
    expect(await loadAutomationTools()).toBeNull();
    h.fetch.mockResolvedValueOnce(new Response('{}', { status: 500 }));
    expect(await loadAutomationTools()).toBeNull();
    h.fetch.mockRejectedValueOnce(new Error('offline'));
    expect(await loadAutomationTools()).toBeNull();
    h.fetch.mockResolvedValueOnce(Response.json(data()));
    expect(await loadAutomationTools()).toEqual(data());
  });

  it('lists it in Integrations only once there is something to show, and opens it on its own page', () => {
    const section = () => render(<ConfirmProvider><IntegrationsSection onOpenSection={() => {}} onOpenApp={() => {}} /></ConfirmProvider>);
    expect(section()).not.toMatch(/automationTools|Automation tools/);
    h.loaded = data();
    expect(section()).toContain('Automation tools');
    expect(section()).not.toContain('https://crm.test/api/v1');
    h.query = 'app=automationTools';
    expect(section()).toContain('https://crm.test/api/v1');
  });
});
