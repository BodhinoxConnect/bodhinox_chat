import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { AdReferralBadge, AdReferralBadgeView, awaitsFirstReply, type AdReferralView } from './ad-referral-badge';

const messages = {
  Inbox: {
    adReferral: {
      startedFromAd: 'Started from ad: {headline}',
      startedFromAdNoHeadline: 'Started from an ad',
      startedFromPost: 'Started from a Facebook or Instagram post',
      viewAd: 'View ad',
      freeWindowOpen: 'Free for {hours}h {minutes}m',
      freeWindowReplyBy: 'Reply within {hours}h {minutes}m',
      freeWindowHint: 'Estimate',
    },
  },
};
const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages}>{node}</NextIntlClientProvider>);
const referral = (patch: Partial<AdReferralView> = {}): AdReferralView =>
  ({ headline: 'Summer sale', source_url: 'https://fb.me/abc', source_type: 'ad', created_at: '2026-11-01T00:00:00.000Z', ...patch });

describe('AdReferralBadge', () => {
  it('shows the ad headline and a safe link to the ad', () => {
    const html = render(<AdReferralBadgeView referral={referral()} />);
    expect(html).toContain('Started from ad: Summer sale');
    expect(html).toContain('href="https://fb.me/abc"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
  });

  it('falls back when there is no headline, and names posts', () => {
    expect(render(<AdReferralBadgeView referral={referral({ headline: null })} />)).toContain('Started from an ad');
    expect(render(<AdReferralBadgeView referral={referral({ source_type: 'post' })} />)).toContain('Facebook or Instagram post');
  });

  it('never links a non-web URL', () => {
    for (const source_url of ['javascript:alert(1)', 'data:text/html,x', 'not a url', null]) {
      const html = render(<AdReferralBadgeView referral={referral({ source_url })} />);
      expect(html).not.toContain('href=');
      expect(html).not.toContain('View ad');
    }
  });

  it('renders nothing until the referral has loaded', () => {
    expect(render(<AdReferralBadge conversationId="11111111-1111-4111-8111-111111111111" />)).toBe('');
  });

  it('looks again on a new message only while the first answer can still open the window', () => {
    const now = Date.parse('2026-11-10T12:00:00.000Z');
    const waits = (hoursAgo: number, first_reply_at: string | null) =>
      awaitsFirstReply(referral({ free_window: { referral_at: new Date(now - hoursAgo * 3_600_000).toISOString(), first_reply_at } }), now);
    expect(waits(2, null)).toBe(true);
    expect(waits(25, null)).toBe(false); // missed for good
    expect(waits(2, new Date(now - 3_600_000).toISOString())).toBe(false);
    expect(awaitsFirstReply(referral(), now)).toBe(false); // the switch is off
    expect(awaitsFirstReply(null, now)).toBe(false);
  });

  it('shows the estimated free window while it runs, and nothing once it is over or without its times', () => {
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000 + 30_000).toISOString();
    const chip = (referral_at: string, first_reply_at: string | null) => render(<AdReferralBadgeView referral={referral({ free_window: { referral_at, first_reply_at } })} />);
    expect(chip(ago(2), ago(1))).toContain('Free for 71h 0m');
    expect(chip(ago(2), ago(1))).toContain('title="Estimate"');
    expect(chip(ago(4), null)).toContain('Reply within 20h 0m');
    for (const html of [chip(ago(100), ago(99)), chip(ago(30), null), render(<AdReferralBadgeView referral={referral()} />)])
      expect(html).not.toContain('data-ad-free-window');
  });
});
