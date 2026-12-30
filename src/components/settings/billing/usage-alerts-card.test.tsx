// Settings → Plan & usage → Usage alerts (v1.3-e).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import en from '../../../../messages/en.json';
import { authFetch } from '@/lib/auth/client';
import { Button } from '@/components/ui/button';
import { loadUsageAlerts, saveUsageAlerts, UsageAlertsCard, usageAlertsDraft, UsageAlertsForm, type UsageAlertsDraft, type UsageAlertsView } from './usage-alerts-card';

const view = (over: Partial<UsageAlertsView['settings']> = {}, currency: string | null = 'INR'): UsageAlertsView => ({
  settings: { thresholds: [80, 90, 100], recipients: null, spend_alert_amount: null, spend_alert_currency: null, ...over },
  limits: { max_thresholds: 4, min_threshold: 10 },
  admins: [{ user_id: 'u1', name: 'Asha', role: 'owner' }, { user_id: 'u2', name: 'Ravi', role: 'admin' }],
  spend: { currency, month_to_date: 1234.5, synced_at: null },
});
const wrap = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{ UsageAlerts: en.UsageAlerts, UiKit: en.UiKit, Analytics: { spend: en.Analytics.spend } }} timeZone="UTC">{node}</NextIntlClientProvider>,
);
const form = (v: UsageAlertsView, draft: UsageAlertsDraft = usageAlertsDraft(v), error: React.ComponentProps<typeof UsageAlertsForm>['error'] = null) =>
  wrap(<UsageAlertsForm view={v} draft={draft} error={error} saving={false} onChange={() => {}} />);
const input = (html: string, id: string) => html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))?.[0] ?? '';

/** Every Button the form renders, so its click handlers can be run without a DOM. */
function buttons(onChange: (next: Partial<UsageAlertsDraft>) => void) {
  const found: React.ComponentProps<typeof Button>[] = [];
  const walk = (node: React.ReactNode): void => React.Children.forEach(node, (child) => {
    if (!React.isValidElement<{ children?: React.ReactNode }>(child)) return;
    if (child.type === Button) found.push(child.props as React.ComponentProps<typeof Button>);
    walk(child.props.children);
  });
  const Probe = () => { const v = view(); const tree = UsageAlertsForm({ view: v, draft: usageAlertsDraft(v), error: null, saving: false, onChange }); walk(tree); return tree; };
  wrap(<Probe />);
  return found;
}

describe('usage alerts card', () => {
  beforeEach(() => { vi.mocked(authFetch).mockReset(); });

  it.each([404, 403, 500])('has nothing to show on %i', async (status) => {
    vi.mocked(authFetch).mockResolvedValueOnce(Response.json({}, { status }));
    expect(await loadUsageAlerts()).toBeNull();
    expect(wrap(<UsageAlertsCard />)).toBe('');
  });

  it('shows the levels below 100 as inputs and 100% as fixed, with room for three', () => {
    const html = form(view());
    expect(html.match(/<input[^>]*aria-label="Warn when a plan limit reaches"[^>]*>/g)).toHaveLength(2);
    expect(html).toContain('>100%</span>');
    expect(html).toContain('Add a level');
    expect(form(view({ thresholds: [50, 70, 90, 100] }))).not.toContain('Add a level');
  });

  it('adds and removes a level', () => {
    const onChange = vi.fn();
    const [removeFirst, , add] = buttons(onChange);
    (removeFirst.onClick as () => void)();
    (add.onClick as () => void)();
    expect(onChange.mock.calls).toEqual([[{ levels: ['90'] }], [{ levels: ['80', '90', ''] }]]);
  });

  it('lists the people only when some are chosen, and forgets who is no longer an admin', () => {
    expect(form(view())).not.toContain('Asha');
    expect(form(view({ recipients: ['u2'] }))).toContain('Asha');
    expect(usageAlertsDraft(view({ recipients: ['u2', 'gone'] }))).toMatchObject({ chosen: true, people: ['u2'] });
    expect(usageAlertsDraft(view({ recipients: ['gone'] }))).toMatchObject({ chosen: false, people: [] });
  });

  it('shows this month’s estimate, or why there is none yet', () => {
    const html = form(view());
    expect(html).toContain('This month so far: about ₹1,234.50');
    expect(input(html, 'usage-alerts-spend')).not.toContain('disabled=""');
    const none = form(view({}, null));
    expect(none).toContain(en.UsageAlerts.spendUnavailable);
    expect(input(none, 'usage-alerts-spend')).toContain('disabled=""');
  });

  it('names the days of the month that are not in the figure', () => {
    const v = view();
    expect(form(v)).not.toContain('no figures here');
    expect(form({ ...v, spend: { ...v.spend, gaps: { waiting: 2, never: 1, open: true } } })).toMatch(/2 days of this period have no figures here\..*1 day of this period has no figures and may never have any\..*The figures of the last days can still change\./);
  });

  it('sends exactly the three settings and maps each refusal to its message', async () => {
    const draft = { levels: ['60'], chosen: true, people: ['u1'], amount: '500.5' };
    vi.mocked(authFetch).mockResolvedValueOnce(Response.json(view()));
    expect(await saveUsageAlerts(draft)).toEqual(view());
    const [url, init] = vi.mocked(authFetch).mock.calls[0];
    expect(url).toBe('/api/account/alert-settings/usage');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual({ thresholds: [60, 100], recipients: ['u1'], spend_alert_amount: 500.5 });

    vi.mocked(authFetch).mockResolvedValueOnce(Response.json(view()));
    await saveUsageAlerts({ levels: [], chosen: false, people: ['u1'], amount: ' ' });
    expect(JSON.parse(String(vi.mocked(authFetch).mock.calls[1][1]?.body))).toEqual({ thresholds: [100], recipients: null, spend_alert_amount: null });

    for (const [code, key] of [['invalid_recipients', 'invalidRecipients'], ['invalid_amount', 'invalidAmount'], ['no_cost_data', 'spendUnavailable'], ['x', 'failed']] as const) {
      vi.mocked(authFetch).mockResolvedValueOnce(Response.json({ code }, { status: 400 }));
      expect(await saveUsageAlerts(draft)).toBe(key);
      expect(form(view(), undefined, key)).toContain(`role="alert"`);
    }
    vi.mocked(authFetch).mockClear();
    for (const levels of [[''], ['100'], ['9'], ['50', '50'], ['80.5']]) expect(await saveUsageAlerts({ ...draft, levels })).toBe('invalidThresholds');
    expect(authFetch).not.toHaveBeenCalled();
  });
});
