// Settings › Channels › Website chat (V1.2, wave 1): admin-only, plan notice, widget list, limit,
// the General tab's empty-domain warning and install code, and the requests behind create, delete
// (asks first) and copy. Rendered statically (no DOM in this suite); the request flows are plain
// functions (webchat-actions.ts).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import en from '../../../../messages/en.json';
import { effectiveChannels, type WorkspaceChannels } from '@/lib/channels/workspace';
import type { WebWidgetDetail } from '@/lib/webchat/widgets';

const h = vi.hoisted(() => ({ canEdit: true, channels: null as WorkspaceChannels | null }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => h.canEdit }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: '11111111-1111-4111-8111-111111111111' }) }));
vi.mock('@/hooks/use-workspace-channels', () => ({
  ChannelsSaveError: class extends Error {},
  useWorkspaceChannels: () => ({ data: h.channels, loading: false, error: false, refresh: vi.fn(), save: vi.fn() }),
}));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ back: vi.fn(), forward: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/billing/entitlements', () => ({ getEntitlements: vi.fn() }));

import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { ChannelsSection } from '../channels-section';
import { GeneralTab } from './general-tab';
import { copyText, createBody, createWidgetRequest, deleteWithConfirm, duplicateWidgetRequest, installCheckRequest, openableDomains, savePrechatForm, widgetPatch } from './webchat-actions';
import { InstallCheckView } from './install-check';
import { WebchatAdmin, WebchatSection, type WebchatListState } from './webchat-section';
import { FormTab, formToSave } from './form-tab';
import { WIDGET_TABS, WidgetTabs } from './widget-tabs';
import { parsePrechatInput } from '@/lib/webchat/prechat';

const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const widget = (over: Partial<WebWidgetDetail> = {}): WebWidgetDetail => ({
  id: '33333333-3333-4333-8333-333333333333', name: 'Main site', public_key: KEY, enabled: true, allowed_domains: ['example.com'],
  created_at: '2026-12-15T00:00:00.000Z', updated_at: '2026-12-15T00:00:00.000Z',
  settings: {}, appearance: {}, display_rules: {}, prechat_form: {}, ...over,
});
const list = (over: Partial<WebchatListState> = {}): WebchatListState =>
  ({ widgets: [widget(), widget({ id: '44444444-4444-4444-8444-444444444444', name: 'Shop', enabled: false, allowed_domains: [] })],
    limit: null, embedOrigin: 'https://app.example.com', ...over });
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} onError={() => {}}><ConfirmProvider>{node}</ConfirmProvider></NextIntlClientProvider>,
);
/** The New widget button's opening tag. */
const newButton = (html: string) => html.match(/<button[^>]*data-testid="webchat-new-widget"[^>]*>/)?.[0] ?? '';
const isDisabled = (tag: string) => /\sdisabled(=""|\s|>)/.test(tag);
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  h.canEdit = true;
  h.channels = { channels: {} as WorkspaceChannels['channels'], enabled: ['whatsapp'], chosen: false, webchat: { available: true, unavailableReason: null, inUse: false } };
});

describe('WebchatSection', () => {
  it('shows members only the admin-only note (the API is admin-only)', () => {
    h.canEdit = false;
    const html = render(<WebchatSection />);
    expect(html).toContain('data-testid="webchat-admin-only"');
    expect(html).toContain(en.Webchat.settings.adminOnly);
    expect(html).not.toContain('webchat-new-widget');
  });

  it('lists the widgets with their state and domain count', () => {
    const html = render(<WebchatAdmin available initial={list()} />);
    expect(html.match(/data-testid="webchat-widget-row"/g)).toHaveLength(2);
    expect(html).toContain('Main site');
    expect(html).toContain('Shop');
    expect(html).toContain('>Enabled<');
    expect(html).toContain('>Off<');
    expect(html).toContain('1 domain');
    expect(html).toContain('No domains');
    expect(html).not.toContain('data-testid="webchat-plan-locked"');
    expect(newButton(html)).not.toBe('');
    expect(isDisabled(newButton(html))).toBe(false);
  });

  it('shows the empty state', () => {
    const html = render(<WebchatAdmin available initial={list({ widgets: [] })} />);
    expect(html).toContain('data-testid="webchat-empty"');
    expect(html).toContain(en.Webchat.settings.empty);
  });

  it('shows the plan notice with a link to the plan, and New widget is disabled without the feature', () => {
    const html = render(<WebchatAdmin available={false} initial={list()} />);
    expect(html).toContain('data-testid="webchat-plan-locked"');
    expect(html).toContain('href="/settings?tab=plan"');
    expect(isDisabled(newButton(html))).toBe(true);
  });

  it('disables New widget with the limit message at the plan limit', () => {
    const html = render(<WebchatAdmin available initial={list({ limit: 2 })} />);
    expect(isDisabled(newButton(html))).toBe(true);
    expect(html).toContain('Your plan allows 2 widgets.');
    const below = render(<WebchatAdmin available initial={list({ limit: 3 })} />);
    expect(below).not.toContain('Your plan allows');
  });
});

describe('GeneralTab', () => {
  const tab = (over: Partial<WebWidgetDetail> = {}, canEdit = true) => render(
    <GeneralTab widget={widget(over)} canEdit={canEdit} onSaved={() => {}} onDeleted={() => {}} embedOrigin="https://app.example.com" />);

  it('warns that a widget with no domain cannot be shown anywhere', () => {
    expect(tab({ allowed_domains: [] })).toContain('This widget cannot be shown on any site until you add a domain');
    expect(tab()).not.toContain('data-testid="webchat-no-domains"');
  });

  it('shows the install code with only the origin and the public key, and the live note', () => {
    const html = tab();
    expect(html).toContain('&lt;script async src=&quot;https://app.example.com/widget/v1.js&quot; data-bodhinox-widget=&quot;wk_abcdefghijklmnopqrstuvwx&quot;&gt;&lt;/script&gt;');
    expect(html).toContain('The chat appears once website chat is live.');
    expect(html).toContain('>Copy<');
  });

  it('offers Save and Delete only to admins', () => {
    expect(tab()).toContain('Delete widget');
    expect(tab()).toContain('data-testid="webchat-duplicate"');
    const readOnly = tab({}, false);
    expect(readOnly).not.toContain('Delete widget');
    expect(readOnly).not.toContain('webchat-duplicate');
    expect(readOnly).not.toContain('>Save<');
  });

  it('shares the tab bar with the pre-chat form (v1.2-w5)', () => {
    expect(WIDGET_TABS.map((t) => t.id)).toEqual(['general', 'appearance', 'rules', 'form', 'ai', 'popups']);
    const html = render(<WidgetTabs widget={widget()} canEdit onSaved={() => {}} onDeleted={() => {}} embedOrigin="https://app.example.com" />);
    expect(html).toContain('role="tablist"');
    expect(html).toContain(en.Webchat.settings.tab.form);
  });
});

describe('webchat-actions', () => {
  it('builds the create body from the name and an optional first domain', () => {
    expect(createBody('  Main  ', '')).toEqual({ name: 'Main', allowed_domains: [] });
    expect(createBody('Main', ' Example.COM ')).toEqual({ name: 'Main', allowed_domains: ['example.com'] });
    expect(createBody('Main', 'https://example.com')).toBeNull();
    expect(createBody('   ', 'example.com')).toBeNull();
  });

  it('posts the create body and maps a refusal to its message key', async () => {
    const send = vi.fn().mockResolvedValueOnce(json(201, { widget: widget() })).mockResolvedValueOnce(json(402, { error: 'plan_limit' }))
      .mockResolvedValueOnce(json(500, { error: 'Internal server error' })).mockRejectedValueOnce(new Error('offline'));
    expect(await createWidgetRequest(send, { name: 'Main', allowed_domains: [] })).toEqual({ ok: true, value: widget() });
    expect(send).toHaveBeenCalledWith('/api/webchat/widgets', expect.objectContaining({ method: 'POST', body: '{"name":"Main","allowed_domains":[]}' }));
    expect(await createWidgetRequest(send, { name: 'Main', allowed_domains: [] })).toEqual({ ok: false, key: 'plan_limit' });
    expect(await createWidgetRequest(send, { name: 'Main', allowed_domains: [] })).toEqual({ ok: false, key: 'saveFailed' });
    expect(await createWidgetRequest(send, { name: 'Main', allowed_domains: [] })).toEqual({ ok: false, key: 'saveFailed' });
  });

  it('[v1.2-w7] duplicates with one POST, and maps the plan limit to its message', async () => {
    const copy = widget({ id: '55555555-5555-4555-8555-555555555555', name: 'Main site (2)', enabled: false });
    const send = vi.fn().mockResolvedValueOnce(json(201, { widget: copy })).mockResolvedValueOnce(json(402, { error: 'plan_limit' })).mockRejectedValueOnce(new Error('offline'));
    expect(await duplicateWidgetRequest(send, 'w1')).toEqual({ ok: true, value: copy });
    expect(send).toHaveBeenCalledWith('/api/webchat/widgets/w1/duplicate', { method: 'POST' });
    expect(await duplicateWidgetRequest(send, 'w1')).toEqual({ ok: false, key: 'plan_limit' });
    expect(await duplicateWidgetRequest(send, 'w1')).toEqual({ ok: false, key: 'saveFailed' });
  });

  it('asks for confirmation before deleting, and sends nothing when the person cancels', async () => {
    const send = vi.fn().mockResolvedValue(json(200, { ok: true }));
    const order: string[] = [];
    const ask = vi.fn(async () => { order.push('ask'); return false; });
    expect(await deleteWithConfirm(send, 'w1', ask)).toEqual({ status: 'cancelled' });
    expect(send).not.toHaveBeenCalled();
    send.mockImplementation(async () => { order.push('send'); return json(200, { ok: true }); });
    expect(await deleteWithConfirm(send, 'w1', async () => { order.push('ask'); return true; })).toEqual({ status: 'deleted' });
    expect(order).toEqual(['ask', 'ask', 'send']);
    expect(send).toHaveBeenCalledWith('/api/webchat/widgets/w1', { method: 'DELETE' });
    send.mockResolvedValue(json(404, { error: 'not_found' }));
    expect(await deleteWithConfirm(send, 'w1', async () => true)).toEqual({ status: 'failed', key: 'not_found' });
  });

  it('sends only the changed fields', () => {
    const w = widget();
    expect(widgetPatch(w, { name: 'Main site', enabled: true, allowed_domains: ['example.com'] })).toBeNull();
    expect(widgetPatch(w, { name: ' New ', enabled: false, allowed_domains: [] })).toEqual({ name: 'New', enabled: false, allowed_domains: [] });
  });

  it('copies the install code text', async () => {
    const writeText = vi.fn(async () => {});
    expect(await copyText({ writeText }, 'snippet')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('snippet');
    expect(await copyText(undefined, 'snippet')).toBe(false);
    expect(await copyText({ writeText: async () => { throw new Error('denied'); } }, 'snippet')).toBe(false);
  });
});

describe('preview and install check (v1.2-w4)', () => {
  const tab = (over: Partial<WebWidgetDetail> = {}, available = true) => render(
    <GeneralTab widget={widget(over)} canEdit onSaved={() => {}} onDeleted={() => {}} embedOrigin="https://app.example.com" available={available} />);

  it('frames the widget in preview mode with a narrow sandbox', () => {
    const iframe = tab().match(/<iframe[^>]*data-testid="webchat-preview"[^>]*>/)?.[0] ?? '';
    expect(iframe).toContain(`src="/widget/frame/${KEY}?preview=1"`);
    expect(iframe).toContain('sandbox="allow-scripts allow-same-origin"');
    expect(iframe).toContain('loading="lazy"');
    expect(iframe).toContain(`title="${en.Webchat.settings.previewTitle}"`);
  });

  it('shows a hint instead of the preview when the widget is off or the plan lacks website chat', () => {
    for (const html of [tab({ enabled: false }), tab({}, false)]) {
      expect(html).not.toContain('data-testid="webchat-preview"');
      expect(html).toContain('data-testid="webchat-preview-unavailable"');
    }
  });

  it('offers open-site links only for exact domains', () => {
    const html = tab({ allowed_domains: ['shop.example.com', '*.example.org'] });
    expect(html).toContain('href="https://shop.example.com/#bodhinox-chat=open" target="_blank" rel="noopener noreferrer"');
    expect(html).not.toContain('example.org/#bodhinox-chat');
    expect(openableDomains(['a.com', '*.b.com'])).toEqual(['a.com']);
    expect(html).toContain('data-testid="webchat-install-check"');
  });

  const view = (over: Record<string, unknown>) => render(<InstallCheckView result={{ enabled: true, has_domains: true, seen: false,
    last_seen_at: null, host: null, sessions_24h: 0, ...over }} />);

  it('shows each install state', () => {
    expect(view({ enabled: false })).toContain('data-testid="webchat-install-off"');
    expect(view({ has_domains: false })).toContain('data-testid="webchat-install-no-domains"');
    const never = view({});
    expect(never).toContain('data-testid="webchat-install-never"');
    expect(never.match(/<li>/g)).toHaveLength(4);
    const seen = view({ seen: true, last_seen_at: new Date(Date.now() - 120_000).toISOString(), host: 'shop.example.com', sessions_24h: 3 });
    expect(seen).toContain('Seen on shop.example.com, 2 minutes ago.');
    expect(seen).toContain('3 chat visits in the last 24 hours.');
    expect(render(<InstallCheckView result={null} />)).toBe('');
  });

  it('requests the install check read-only and maps failures', async () => {
    const install = { enabled: true, has_domains: true, seen: false, last_seen_at: null, host: null, sessions_24h: 0 };
    const send = vi.fn(async () => json(200, { install }));
    expect(await installCheckRequest(send, 'w1')).toEqual({ ok: true, value: install });
    expect(send).toHaveBeenCalledWith('/api/webchat/widgets/w1/install-check', { cache: 'no-store' });
    expect(await installCheckRequest(async () => json(404, { error: 'not_found' }), 'w1')).toEqual({ ok: false, key: 'not_found' });
    expect(await installCheckRequest(async () => { throw new Error('offline'); }, 'w1')).toEqual({ ok: false, key: 'loadFailed' });
  });
});

// Website chat is its own Settings rail entry (Channels group); the page hides it with webchatHidden.
describe('ChannelsSection', () => {
  beforeEach(() => {
    h.channels = effectiveChannels({ rows: {}, connections: { whatsapp: 'none', instagram: 'none' }, instagramPlatform: true, instagramPlan: true });
  });

  it('opens the website chat page without the WhatsApp or Instagram switch', () => {
    const html = render(<ChannelsSection active="webchat" />);
    expect(html).toContain('data-support-area="settings.channels"');
    expect(html).not.toContain('consent-keywords');
  });
});

describe('FormTab (v1.2-w5)', () => {
  const FIELD = '77777777-7777-4777-8777-777777777777';
  const saved = { mode: 'before', fields: { name: 'required', email: 'off', phone: 'off' },
    questions: [{ id: 'q1', label: 'Which product?', field_id: FIELD, required: true }],
    consent: { enabled: true, text: 'I agree', policy_url: 'https://example.com/privacy', version: 'v0123456789ab' }, consent_history: [],
    whatsapp_opt_in: { enabled: true, text: 'Offers' }, starters: ['Where is my order?'] };
  const formTab = (canEdit = true, prechat_form: Record<string, unknown> = saved) => render(
    <FormTab widget={widget({ prechat_form })} canEdit={canEdit} onSaved={() => {}} onDeleted={() => {}} embedOrigin="https://app.example.com" />);

  it('shows the saved form, its consent version and the preview', () => {
    const html = formTab();
    for (const text of ['Which product?', 'I agree', 'https://example.com/privacy', 'Current version: v0123456789ab', 'Where is my order?', en.Webchat.settings.form.optInNeedsPhone])
      expect(html).toContain(text);
    expect(html).toContain('data-testid="webchat-preview"');
    expect(html).toContain('data-testid="webchat-form-save"');
  });

  it('is read-only for a non-admin', () => {
    const html = formTab(false);
    expect(html).not.toContain('data-testid="webchat-form-save"');
    expect(html).not.toContain(en.Webchat.settings.form.addStarter);
    expect(html.match(/<textarea[^>]*>/)?.[0]).toMatch(/\sdisabled/);
  });

  it('opens an empty form for a widget that has none', () => {
    const html = formTab(true, {});
    expect(html).toContain(en.Webchat.settings.form.noQuestions);
    expect(html).not.toContain('webchat-form-consent-text');
  });

  it('saves one PATCH with the whole form, without blank starters or an offers box that has no phone field', async () => {
    const input = parsePrechatInput({ mode: saved.mode, fields: saved.fields, questions: saved.questions, consent: { enabled: true, text: 'I agree' } })!;
    const form = formToSave({ ...input, whatsapp_opt_in: { enabled: true, text: 'Offers' }, starters: [' Hi ', ' '] });
    expect(form).toMatchObject({ starters: ['Hi'], whatsapp_opt_in: { enabled: false, text: 'Offers' }, consent: { policy_url: null } });
    const send = vi.fn(async () => json(200, { widget: widget() }));
    expect((await savePrechatForm(send, 'w1', form)).ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('/api/webchat/widgets/w1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ prechat_form: form }) }));
    expect(await savePrechatForm(async () => json(400, { error: 'invalid_request' }), 'w1', form)).toEqual({ ok: false, key: 'invalid_request' });
  });

  it('the default wordings fit the limits in every language', async () => {
    for (const locale of ['en', 'es', 'ko', 'pt']) {
      const messages = (await import(`../../../../messages/${locale}.json`)).default as typeof en;
      const { consentDefault, whatsappOptInDefault } = messages.Webchat.settings.form;
      expect(parsePrechatInput({ mode: 'before', fields: { phone: 'optional' }, consent: { enabled: true, text: consentDefault },
        whatsapp_opt_in: { enabled: true, text: whatsappOptInDefault } }), locale).not.toBeNull();
    }
  });
});
