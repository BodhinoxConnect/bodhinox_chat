import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import messages from '../../../../messages/en.json';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import type { MarketingRouteView } from '@/lib/whatsapp/marketing-route';
import { MarketingRouteRowView, NumberMarketingRouteRow } from './number-marketing-route-row';

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages}>{node}</NextIntlClientProvider>);
const view = (extra: Partial<MarketingRouteView> = {}): MarketingRouteView => ({
  enabled: true, activity_sharing: false, status: 'ONBOARDED', status_checked_at: null, refused_at: null, refused_code: null, active: true, ...extra,
});
const row = (extra: Partial<MarketingRouteView> = {}, canEdit = true) =>
  render(<MarketingRouteRowView view={view(extra)} canEdit={canEdit} busy={false} onChange={() => {}} onCheck={() => {}} />);
const disabled = (html: string) => [...html.matchAll(/<[^>]*role="switch"[^>]*>/g)].map(([tag]) => /\b(disabled=""|aria-disabled="true"|data-disabled="")/.test(tag));
const text = messages.whatsappNumbers.marketingRoute;
const escaped = (s: string) => s.replaceAll('>', '&gt;');

describe('NumberMarketingRouteRow', () => {
  it('renders nothing until the server answers (404 while the switch is off), nor for a removed or disconnected number', () => {
    expect(render(<NumberMarketingRouteRow number={{ id: 'n1', status: 'connected', removed: false }} canEdit />)).toBe('');
    expect(render(<NumberMarketingRouteRow number={{ id: 'n1', status: 'connected', removed: true }} canEdit />)).toBe('');
    expect(render(<NumberMarketingRouteRow number={{ id: 'n1', status: 'disconnected', removed: false }} canEdit />)).toBe('');
  });

  it('only admins can change it', () => {
    expect(disabled(row())).toEqual([false, false]);
    // Check asks Meta again, so it shows only until Meta has confirmed the number.
    expect(row()).not.toContain(`>${text.check}<`);
    expect(row({ status: null })).toContain(`>${text.check}<`);
    expect(disabled(row({}, false))).toEqual([true, true]);
    expect(row({ status: null }, false)).not.toContain(`>${text.check}<`);
  });

  it('explains what activity sharing does', () => {
    expect(row()).toContain(text.activitySharingHelp);
  });

  it('says where the number stands', () => {
    expect(row()).toContain(text.status.onboarded);
    expect(row({ status: 'ELIGIBLE', active: false })).toContain(escaped(text.status.eligible));
    expect(row({ status: null, active: false })).toContain(text.status.unknown);
    expect(row({ refused_at: '2027-02-21T00:00:00Z', refused_code: 10, active: false })).toContain(text.status.refused);
    // Off: nothing is paused.
    expect(row({ enabled: false, active: false })).toContain(text.status.onboarded);
  });
});
