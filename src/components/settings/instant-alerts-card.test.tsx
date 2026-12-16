// Settings › Notifications: the admins' "email urgent alerts straight away" switches (v1.3-a).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'a' }) }));

import { authFetch } from '@/lib/auth/client';
import { InstantAlertsGroup, loadInstantAlerts, saveInstantAlert, type AlertSettingsView } from './instant-alerts-card';

const view = (over: Partial<AlertSettingsView> = {}): AlertSettingsView => ({
  settings: { instant_events: ['flow_failed'] }, urgent_events: ['number_quality', 'flow_failed'], can_manage: true, email_available: true, ...over,
});
const markup = (v: AlertSettingsView | null, busy = false) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
    <InstantAlertsGroup view={v} busy={busy} onToggle={() => {}} />
  </NextIntlClientProvider>,
);
const switches = (html: string) => html.match(/<[^>]*role="switch"[^>]*>/g) ?? [];

describe('instant alerts card (v1.3-a)', () => {
  beforeEach(() => { vi.mocked(authFetch).mockReset(); });

  it('shows nothing while the switch is off or to a member who cannot change it', async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(Response.json({ error: 'Not found' }, { status: 404 }));
    const off = await loadInstantAlerts();
    expect(off).toBeNull();
    expect(markup(off)).toBe('');
    expect(markup(view({ can_manage: false }))).toBe('');
  });

  it('has one switch per urgent alert, on when listed', () => {
    const tags = switches(markup(view()));
    expect(tags).toHaveLength(2);
    expect(tags[0]).toContain('aria-label="NotificationEvents.number_quality.label"');
    expect(tags[0]).toContain('aria-checked="false"');
    expect(tags[1]).toContain('aria-checked="true"');
    for (const tag of switches(markup(view(), true))) expect(tag).toContain('aria-disabled="true"');
  });

  it('says so when email is not set up', () => {
    expect(markup(view({ email_available: false }))).toContain('InstantAlerts.emailUnavailable');
    expect(markup(view())).not.toContain('InstantAlerts.emailUnavailable');
  });

  it('saves the full list with the one change, and throws (so the switch stays) when it was not saved', async () => {
    const saved = view({ settings: { instant_events: ['number_quality', 'flow_failed'] } });
    vi.mocked(authFetch).mockResolvedValueOnce(Response.json(saved));
    expect(await saveInstantAlert(view(), 'number_quality', true)).toEqual(saved);
    const [url, init] = vi.mocked(authFetch).mock.calls[0];
    expect(url).toBe('/api/account/alert-settings');
    expect(init).toMatchObject({ method: 'PUT', body: JSON.stringify({ instant_events: ['number_quality', 'flow_failed'] }) });
    vi.mocked(authFetch).mockResolvedValueOnce(new Response('{}', { status: 500 }));
    await expect(saveInstantAlert(view(), 'flow_failed', false)).rejects.toThrow();
    expect(vi.mocked(authFetch).mock.calls[1][1]).toMatchObject({ body: JSON.stringify({ instant_events: [] }) });
  });
});
