// Settings › Website chat › a widget › AI (v1.5-j) and the install tabs, rendered statically like webchat-section.test.tsx;
// the requests are plain functions (webchat-actions.ts).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import en from '../../../../messages/en.json';
import type { WebWidgetDetail } from '@/lib/webchat/widgets';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: null }) }));
vi.mock('@/lib/data/client', () => ({ createClient: vi.fn() }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: '11111111-1111-4111-8111-111111111111' }) }));

import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { AiTab, isEmptyDraft, rulesFromDrafts } from './ai-tab';
import { InstallInstructions } from './install-instructions';
import { loadAgentRules, saveAgentRules, saveAiIdentity } from './webchat-actions';
import { WidgetTabs } from './widget-tabs';

const t = en.Webchat.settings;
const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const ID = '33333333-3333-4333-8333-333333333333';
const AGENT = '44444444-4444-4444-8444-444444444444';
const widget = (over: Partial<WebWidgetDetail> = {}): WebWidgetDetail => ({
  id: ID, name: 'Main site', public_key: KEY, enabled: true, allowed_domains: ['example.com'],
  created_at: '2026-12-15T00:00:00.000Z', updated_at: '2026-12-15T00:00:00.000Z', settings: {}, appearance: {}, display_rules: {}, prechat_form: {}, ...over,
});
const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} onError={() => {}}><ConfirmProvider>{node}</ConfirmProvider></NextIntlClientProvider>);
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('the AI tab', () => {
  it('is listed only while the widget says AI is available', () => {
    const tabs = (w: WebWidgetDetail) => render(<WidgetTabs widget={w} canEdit onSaved={() => {}} onDeleted={() => {}} embedOrigin="https://app.example.com" />);
    expect(tabs(widget())).not.toContain(`>${t.tab.ai}<`);
    expect(tabs(widget({ ai_available: true }))).toContain(`>${t.tab.ai}<`);
  });

  it('shows the stored name and the avatar, and Save only to admins', () => {
    const html = (canEdit: boolean) => render(<AiTab widget={widget({ ai_available: true, settings: { ai_display_name: 'Maya', ai_avatar: AGENT } })}
      canEdit={canEdit} onSaved={() => {}} onDeleted={() => {}} embedOrigin="https://app.example.com" />);
    expect(html(true)).toMatch(/<input[^>]*id="webchat-ai-name"[^>]*value="Maya"/);
    expect(html(true)).toContain(`/api/public/webchat/${KEY}/asset/${AGENT}`);
    expect(html(true)).toContain('data-testid="webchat-ai-identity-save"');
    expect(html(true)).toContain(t.ai.rulesTitle);
    expect(html(false)).not.toContain('webchat-ai-identity-save');
  });

  it('builds the PUT body in the shown order, normalising patterns and dropping empty starters', () => {
    expect(rulesFromDrafts([
      { key: 1, pattern: ' https://example.com/pricing/ ', agent: AGENT, greeting: '  Hi ', starters: [' Plans? ', ''] },
      { key: 2, pattern: '*', agent: '', greeting: '', starters: ['Help'] },
    ])).toEqual([
      { pattern: '/pricing', agent_id: AGENT, greeting: 'Hi', starters: ['Plans?'] },
      { pattern: '*', agent_id: null, greeting: null, starters: ['Help'] },
    ]);
  });

  it('flags a rule left empty after its agent was deleted, so Save is blocked instead of the whole list being refused', () => {
    // GET returns the rule with agent_id null after the agent is deleted (FK SET NULL); the tab drafts it as agent ''.
    expect(isEmptyDraft({ agent: '', greeting: '', starters: [] })).toBe(true);
    expect(isEmptyDraft({ agent: '', greeting: '  ', starters: [' ', ''] })).toBe(true);
    expect(isEmptyDraft({ agent: AGENT, greeting: '', starters: [] })).toBe(false);
    expect(isEmptyDraft({ agent: '', greeting: 'Hi', starters: [] })).toBe(false);
    expect(isEmptyDraft({ agent: '', greeting: '', starters: ['Help'] })).toBe(false);
  });

  it('loads and saves the rules with one request each, mapping refusals', async () => {
    const rules = [{ pattern: '/pricing*', agent_id: AGENT, greeting: 'Hi', starters: [] }];
    const send = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => json(200, { rules, agents: [{ id: AGENT, name: 'Sales', webchat: true }] }));
    expect(await loadAgentRules(send, ID)).toEqual({ ok: true, value: { rules, agents: [{ id: AGENT, name: 'Sales', webchat: true }] } });
    expect(send).toHaveBeenLastCalledWith(`/api/webchat/widgets/${ID}/agent-rules`, { cache: 'no-store' });
    expect(await saveAgentRules(send, ID, rules)).toEqual({ ok: true, value: rules });
    const [url, init] = send.mock.calls[1];
    expect(url).toBe(`/api/webchat/widgets/${ID}/agent-rules`);
    expect(init).toMatchObject({ method: 'PUT' });
    expect(JSON.parse(String(init?.body))).toEqual({ rules });
    send.mockResolvedValueOnce(json(402, { error: 'plan_limit' }));
    expect(await saveAgentRules(send, ID, rules)).toEqual({ ok: false, key: 'plan_limit' });
    send.mockResolvedValueOnce(json(404, { error: 'Not found' }));
    expect(await loadAgentRules(send, ID)).toEqual({ ok: false, key: 'loadFailed' });
  });

  it('saves the AI name and avatar through the widget PATCH', async () => {
    const send = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => json(200, { widget: widget() }));
    await saveAiIdentity(send, ID, { ai_display_name: 'Maya', ai_avatar: null });
    expect(send.mock.calls[0][0]).toBe(`/api/webchat/widgets/${ID}`);
    expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toEqual({ ai_display_name: 'Maya', ai_avatar: null });
  });
});

describe('install instructions', () => {
  it('General keeps the plain snippet with the switch off and shows the tabs only while AI is available', () => {
    const general = (w: WebWidgetDetail) => render(<WidgetTabs widget={w} canEdit onSaved={() => {}} onDeleted={() => {}} embedOrigin="https://app.example.com" />);
    const off = general(widget());
    expect(off).toContain('data-testid="webchat-snippet"');
    expect(off).not.toContain(`>${t.install.wordpress}<`);
    const on = general(widget({ ai_available: true }));
    expect(on).toContain('data-testid="webchat-snippet"');
    expect(on).toContain(`>${t.install.wordpress}<`);
  });

  it('opens on the code tab with the same snippet block, and offers WordPress and Shopify', () => {
    const snippet = `<script async src="https://app.example.com/widget/v1.js" data-bodhinox-widget="${KEY}"></script>`;
    const html = render(<InstallInstructions snippet={snippet} />);
    expect(html).toContain('data-testid="webchat-snippet"');
    expect(html).toContain('&lt;script async src=&quot;https://app.example.com/widget/v1.js&quot;');
    for (const label of [t.install.code, t.install.wordpress, t.install.shopify]) expect(html).toContain(`>${label}<`);
    expect(html).not.toContain('webchat-install-wordpress');
  });
});
