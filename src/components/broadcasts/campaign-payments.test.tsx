// Backlog 347 on screen: the payments card of a campaign, and when it stays away.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const authFetch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/client', () => ({ authFetch }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

import en from '../../../messages/en.json';
import { fetchPaymentGroupContacts, fetchPaymentGroups, type PaymentGroupCounts } from '@/lib/broadcasts/campaign-client';
import { CampaignPaymentsCard, CampaignPaymentsView } from './campaign-payments';

const html = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>{node}</NextIntlClientProvider>);
const view = (groups: PaymentGroupCounts | null) => html(<CampaignPaymentsView groups={groups} onShow={vi.fn()} onRetry={vi.fn()} />);
const answer = (status: number, body: unknown = {}) => authFetch.mockResolvedValue(new Response(JSON.stringify(body), { status }));
const counts = { paid: 1200, payment_pending: 3, payment_failed: 0, did_not_buy: 40 };

beforeEach(() => authFetch.mockReset());

describe('the payments card', () => {
  it('shows nothing before (or without) an answer', () => {
    expect(html(<CampaignPaymentsCard campaign={{ id: 'b', name: 'Sale' }} refreshKey="sent:1" />)).toBe('');
  });

  it('opens the list of a group with people, and only shows the number of an empty one', () => {
    const out = view(counts);
    expect(out.match(/<button/g)).toHaveLength(3);
    expect(out).toContain('aria-label="Paid: 1,200, show the list"');
    expect(out).toContain('Payment failed');
    expect(out).not.toContain('Payment failed: 0');
  });

  it('says what it cannot see, and why the numbers can be lower than the total', () => {
    const out = view(counts);
    expect(out).toContain('only seen when your store');
    expect(out).toContain('less than the total');
  });

  it('offers a retry when the counts could not be loaded', () => {
    expect(view(null)).toMatch(/role="alert".*Retry/);
  });
});

describe('the calls behind it', () => {
  it('reads "off", "not allowed" and "no answer" as no card, and a server error as a failure', async () => {
    answer(200, { groups: counts });
    expect(await fetchPaymentGroups('b')).toEqual(counts);
    for (const status of [404, 403]) {
      answer(status, { error: 'Not found' });
      expect(await fetchPaymentGroups('b')).toBeNull();
    }
    authFetch.mockRejectedValue(new Error('offline'));
    expect(await fetchPaymentGroups('b')).toBeNull();
    answer(500);
    await expect(fetchPaymentGroups('b')).rejects.toThrow();
  });

  it('asks for one group from an offset', async () => {
    answer(200, { contacts: [], total: 0 });
    await fetchPaymentGroupContacts('b', 'did_not_buy', 50);
    expect(authFetch.mock.calls[0][0]).toBe('/api/broadcasts/b/payment-groups?group=did_not_buy&offset=50');
  });
});
