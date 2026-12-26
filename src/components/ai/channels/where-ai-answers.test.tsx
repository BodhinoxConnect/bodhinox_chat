import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn(() => new Promise<Response>(() => {})) }));

import { WhereAiAnswersList } from './where-ai-answers';
import { AiMasterSwitch } from './ai-master-switch';
import type { AiChannelsView } from '@/lib/ai/agent-accounts-view';

const load = (locale: string) => JSON.parse(readFileSync(`${process.cwd()}/messages/${locale}.json`, 'utf8')) as Record<string, Record<string, unknown>>;
const en = load('en');
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ AiStudio: en.AiStudio }} onError={() => {}}>{node}</NextIntlClientProvider>,
);
const noop = () => {};
const view = (over: Partial<AiChannelsView> = {}): AiChannelsView => ({
  can_edit: true, ai_active: true, configured: true, plan_ai: true, instagram_available: true,
  channel_on: { whatsapp: true, instagram: true }, webchat: { available: false, on: false },
  agents: [
    { id: 'a1', name: 'Assistant', enabled: true, is_default: true, channels: ['whatsapp', 'instagram'] },
    { id: 'a2', name: 'Sales agent', enabled: true, is_default: false, channels: ['whatsapp'] },
  ],
  accounts: [
    { id: 'wa1', channel: 'whatsapp', name: 'Front desk', detail: '1098', connection: 'connected', needs_page: false },
    { id: 'wa2', channel: 'whatsapp', name: 'Support', detail: null, connection: 'connected', needs_page: false },
    { id: 'ig1', channel: 'instagram', name: '@shop', detail: null, connection: 'connected', needs_page: true },
    { id: 'ig2', channel: 'instagram', name: '@old', detail: null, connection: 'disconnected', needs_page: false },
  ],
  bindings: [
    { agent_id: 'a1', account_id: 'wa2', enabled: false },
    { agent_id: 'a2', account_id: 'wa2', enabled: false },
    { agent_id: 'a2', account_id: 'wa1', enabled: true },
  ],
  ...over,
});
const switches = (html: string) => [...html.matchAll(/role="switch"[^>]*/g)].map((m) => m[0]);

describe('Where the AI answers (Channels tab)', () => {
  it('groups WhatsApp and Instagram with a switch, the agent and a plain status per row', () => {
    const html = render(<WhereAiAnswersList view={view()} onSave={noop} />);
    expect(html).toContain('WhatsApp');
    expect(html).toContain('Instagram');
    expect(html).toContain('AI answers here with Sales agent');
    expect(html).toContain('Off: messages go to your team');
    expect(html).toContain('Disconnected. Reconnect to use.');
    expect(html).toContain('aria-label="Agent that answers on Front desk"');
    // The Instagram account that may need its Facebook Page links to Channels settings.
    expect(html).toContain('linked Facebook Page');
    expect(html).toContain('href="/settings?tab=instagram"');
    expect(html).toContain('answered by default');
    // Four rows; the disconnected one is disabled.
    expect(switches(html)).toHaveLength(4);
  });

  it('says what to do when nothing is set up, and disables every switch', () => {
    const html = render(<WhereAiAnswersList view={view({ configured: false })} onSave={noop} onOpenSetup={noop} />);
    expect(html).toContain('Not set up: add a model in Settings › AI setup first.');
    expect(html).toContain('Open setup');
    expect(html).toContain('Not set up: add a model in Settings › AI setup');
    expect(switches(html).every((s) => s.includes('disabled'))).toBe(true);
  });

  it('is read-only for a member', () => {
    const html = render(<WhereAiAnswersList view={view({ can_edit: false })} onSave={noop} />);
    expect(html).toContain('Only admins can change where the AI answers.');
    expect(switches(html).every((s) => s.includes('disabled'))).toBe(true);
    expect(html).not.toContain('>Connect<');
  });

  it('shows the paused and plan states', () => {
    expect(render(<WhereAiAnswersList view={view({ ai_active: false })} onSave={noop} />)).toContain('AI is paused for the whole workspace.');
    const plan = render(<WhereAiAnswersList view={view({ plan_ai: false })} onSave={noop} />);
    expect(plan).toContain('Your plan does not include AI replies.');
    expect(plan).toContain('href="/settings?tab=plan"');
    const noIg = render(<WhereAiAnswersList view={view({ instagram_available: false, accounts: [] })} onSave={noop} />);
    expect(noIg).toContain('Instagram is not in your plan.');
    expect(noIg).toContain('No WhatsApp number connected.');
  });
});

describe('Where this agent answers (agent editor)', () => {
  it("shows this agent's own switches and who answers elsewhere", () => {
    const html = render(<WhereAiAnswersList view={view()} agentId="a1" onSave={noop} />);
    expect(html).toContain('This agent answers here');
    expect(html).toContain('This agent does not answer here');
    expect(html).toContain('answered by this agent');
    // No agent picker inside the editor.
    expect(html).not.toContain('Agent that answers on');
  });
});

describe('AI master switch line', () => {
  it('reads "AI answers customers: On" and turns off for the whole workspace', () => {
    expect(render(<AiMasterSwitch view={view()} onChange={noop} />)).toContain('AI answers customers: On');
    const off = render(<AiMasterSwitch view={view({ ai_active: false })} onChange={noop} />);
    expect(off).toContain('AI answers customers: Off');
    expect(off).toContain('Paused: messages go to your team.');
  });

  it('cannot be switched on before setup, and offers Setup to an admin', () => {
    const html = render(<AiMasterSwitch view={view({ configured: false })} onChange={noop} onOpenSetup={noop} />);
    expect(html).toContain('Open setup');
    expect(switches(html)[0]).toContain('disabled');
  });
});

describe('translations', () => {
  it('has every new string in es, ko and pt', () => {
    const keys = (o: unknown, prefix = ''): string[] => Object.entries(o as Record<string, unknown>).flatMap(([k, v]) =>
      v && typeof v === 'object' ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`]);
    const want = keys({ where: (en.AiStudio as Record<string, unknown>).where, master: (en.AiStudio as Record<string, unknown>).master });
    for (const locale of ['es', 'ko', 'pt']) {
      const ai = load(locale).AiStudio as Record<string, unknown>;
      expect(keys({ where: ai.where, master: ai.master }), locale).toEqual(want);
    }
  });
});
