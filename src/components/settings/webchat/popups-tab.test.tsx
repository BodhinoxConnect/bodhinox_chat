// Settings › Website chat › a widget › Pop-ups (v2.2-f), rendered statically like ai-tab.test.tsx; the requests are plain functions.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import en from '../../../../messages/en.json';
import type { PopupRow } from '@/lib/webchat/popup-store';
import type { WebWidgetDetail } from '@/lib/webchat/widgets';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: null }) }));
vi.mock('@/lib/data/client', () => ({ createClient: vi.fn() }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: '11111111-1111-4111-8111-111111111111' }) }));

import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { draftOfPopup, PopupForm, PopupLeads, PopupList, popupOf, PopupPreview, PopupsTab } from './popups-tab';
import { deletePopupWithConfirm, loadPopupLeads, loadPopups, savePopup } from './webchat-actions';
import { WidgetTabs } from './widget-tabs';

const t = en.Webchat.settings.popups;
const WIDGET = '33333333-3333-4333-8333-333333333333';
const ID = '44444444-4444-4444-8444-444444444444';
const NUMBER = '55555555-5555-4555-8555-555555555555';
const widget = (over: Partial<WebWidgetDetail> = {}): WebWidgetDetail => ({
  id: WIDGET, name: 'Main site', public_key: 'wk_abcdefghijklmnopqrstuvwx', enabled: true, allowed_domains: ['example.com'],
  created_at: '2026-12-15T00:00:00.000Z', updated_at: '2026-12-15T00:00:00.000Z', settings: {}, appearance: {}, display_rules: {}, prechat_form: {}, ...over,
});
const popup = (over: Partial<PopupRow> = {}): PopupRow => ({
  id: ID, position: 0, name: 'Diwali offer', kind: 'coupon', enabled: true, whatsapp_config_id: NUMBER,
  content: { headline: '10% off', body: 'Today only', button_label: '', badge: '10% OFF', fine_print: 'Once per person', collect_phone: true },
  rules: { pages: { mode: 'only', patterns: ['/shop'] }, devices: 'all', after_seconds: 5, scroll_percent: null, repeat_days: 7 },
  message_text: 'Hi, my coupon', reply_text: 'SAVE10', created_at: '2027-01-01T00:00:00.000Z', updated_at: '2027-01-01T00:00:00.000Z', stats: { codes: 12, claimed: 1 }, ...over,
});
const numbers = [{ id: NUMBER, phone: '+91 98000 00000' }];
const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={en} onError={() => {}}><ConfirmProvider>{node}</ConfirmProvider></NextIntlClientProvider>);
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const nothing = () => {};
const list = (popups: PopupRow[], usable = numbers) => render(<PopupList data={{ popups, numbers: usable }} busy={false} onNew={nothing} onToggle={nothing}
  onEdit={nothing} onLeads={nothing} onDelete={nothing} />);

describe('the Pop-ups tab', () => {
  it('is listed only while the widget says pop-ups are available', () => {
    const tabs = (w: WebWidgetDetail) => render(<WidgetTabs widget={w} canEdit onSaved={nothing} onDeleted={nothing} embedOrigin="https://app.example.com" />);
    expect(tabs(widget())).not.toContain(`>${en.Webchat.settings.tab.popups}<`);
    expect(tabs(widget({ popups_available: true }))).toContain(`>${en.Webchat.settings.tab.popups}<`);
  });

  it('is for admins', () => {
    const html = render(<PopupsTab widget={widget()} canEdit={false} onSaved={nothing} onDeleted={nothing} embedOrigin="" />);
    expect(html).toContain(en.Webchat.settings.adminOnly);
    expect(html).toContain('data-support-area="settings.webchat.popups"');
  });

  it('lists each pop-up with its counts and switch', () => {
    const html = list([popup(), popup({ id: WIDGET, name: 'Second', enabled: false, stats: { codes: 1, claimed: 0 } })]);
    expect(html).toContain('Diwali offer');
    expect(html).toContain('12 codes');
    expect(html).toContain('1 lead');
    expect(html).toContain('1 code ');
    expect(html).toContain('0 leads');
    expect(html).toContain('aria-label="Show Diwali offer"');
  });

  it('says why a new one cannot be made', () => {
    const button = (html: string) => /<button[^>]*data-testid="webchat-popup-new"[^>]*>/.exec(html)![0];
    expect(button(list([]))).not.toContain(' disabled=""');
    expect(list([])).toContain(t.empty);
    expect(button(list([], []))).toContain(' disabled=""');
    expect(list([], [])).toContain(t.noNumbers);
    expect(button(list(Array.from({ length: 10 }, (_, i) => popup({ id: String(i) }))))).toContain(' disabled=""');
  });
});

describe('the editor', () => {
  it('turns a pop-up into fields and back', () => {
    const { id, position, created_at, updated_at, stats, ...input } = popup();
    expect([id, position, created_at, updated_at, stats]).toHaveLength(5);
    expect(popupOf(draftOfPopup(popup()))).toEqual(input);
    for (const bad of [{ name: '' }, { number: '' }, { seconds: 'x' }, { scroll: '101' }, { repeatDays: '' }, { patterns: 'no slash here' }, { reply: ' ' }])
      expect(popupOf({ ...draftOfPopup(popup()), ...bad }), JSON.stringify(bad)).toBeNull();
    expect(popupOf({ ...draftOfPopup(popup()), seconds: '' })?.rules.after_seconds).toBeNull();
  });

  it('shows the fields of the chosen kind and says when the reply goes out', () => {
    const form = (over: Partial<PopupRow>) => render(<PopupForm draft={draftOfPopup(popup(over))} numbers={numbers} locked={false} onChange={nothing} />);
    expect(form({})).toContain('id="webchat-popup-badge"');
    expect(form({})).toContain('id="webchat-popup-seconds"');
    expect(form({})).toContain(t.replyHint);
    expect(form({ kind: 'timed' })).not.toContain('id="webchat-popup-badge"');
    expect(form({ kind: 'exit_intent' })).not.toContain('id="webchat-popup-seconds"');
    expect(form({ kind: 'exit_intent' })).toContain(t.kindHint.exit_intent);
  });

  it('previews the card with plain text', () => {
    const html = render(<PopupPreview draft={{ ...draftOfPopup(popup()), headline: '<b>Big</b>' }} />);
    expect(html).toContain('&lt;b&gt;Big&lt;/b&gt;');
    expect(html).toContain('10% OFF');
    expect(html).toContain(en.WebchatWidget.popupButton);
    expect(html).toContain(en.WebchatWidget.popupPhone);
  });
});

it('the leads show their state, and a typed number as not verified', () => {
  const lead = { created_at: '2027-01-05T10:00:00.000Z', page_path: '/shop', contact_id: null, typed_phone: null };
  const html = render(<PopupLeads leads={[{ ...lead, status: 'claimed', contact_id: ID }, { ...lead, status: 'waiting', typed_phone: '+919800011111' }]} />);
  expect(html).toContain(`href="/contacts/${ID}"`);
  expect(html).toContain('Typed number (not verified): +919800011111');
  expect(html).toContain(t.leadStatus.waiting);
  expect(render(<PopupLeads leads={[]} />)).toContain(t.leadsEmpty);
});

describe('requests', () => {
  it('loads the list and the leads', async () => {
    const send = vi.fn(async () => json(200, { popups: [popup()], numbers }));
    expect(await loadPopups(send, WIDGET)).toEqual({ ok: true, value: { popups: [popup()], numbers } });
    expect(send).toHaveBeenCalledWith(`/api/webchat/widgets/${WIDGET}/popups`, { cache: 'no-store' });
    expect(await loadPopupLeads(async () => json(200, { leads: [] }), WIDGET, ID)).toEqual({ ok: true, value: [] });
    expect(await loadPopups(async () => json(500, {}), WIDGET)).toEqual({ ok: false, key: 'loadFailed' });
  });

  it('creates with POST, toggles with PATCH, and names the refusals', async () => {
    const send = vi.fn(async () => json(200, { popup: popup() }));
    await savePopup(send, WIDGET, null, { name: 'x' });
    await savePopup(send, WIDGET, ID, { enabled: false });
    expect(send.mock.calls.map((call) => (call as unknown[]).slice(0, 2))).toMatchObject([
      [`/api/webchat/widgets/${WIDGET}/popups`, { method: 'POST' }], [`/api/webchat/widgets/${WIDGET}/popups/${ID}`, { method: 'PATCH', body: '{"enabled":false}' }]]);
    for (const key of ['popup_limit', 'number_not_found', 'plan_limit', 'not_found'] as const) {
      expect(await savePopup(async () => json(409, { error: key }), WIDGET, null, {})).toEqual({ ok: false, key });
      expect(en.Webchat.errors[key]).toBeTruthy();
    }
    expect(await savePopup(async () => { throw new Error('offline'); }, WIDGET, null, {})).toEqual({ ok: false, key: 'saveFailed' });
  });

  it('deletes only after the person confirms', async () => {
    const send = vi.fn(async () => json(200, { ok: true }));
    expect(await deletePopupWithConfirm(send, WIDGET, ID, async () => false)).toEqual({ status: 'cancelled' });
    expect(send).not.toHaveBeenCalled();
    expect(await deletePopupWithConfirm(send, WIDGET, ID, async () => true)).toEqual({ status: 'deleted' });
    expect(send).toHaveBeenCalledWith(`/api/webchat/widgets/${WIDGET}/popups/${ID}`, { method: 'DELETE' });
  });
});
