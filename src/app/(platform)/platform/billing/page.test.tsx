// Billing reconciliation: every kind has words, and "Re-fetch from provider" is offered only where a fresh look at the
// subscription can settle the item: not for a shared key and not for the calling balance (ca3-a).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

// A server render runs no effects: the list, the page's first state that begins with null, is given here instead of by the fetch.
const h = vi.hoisted(() => ({ items: undefined as unknown }));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  const useState = (initial: unknown) => {
    const given = initial === null ? h.items : undefined;
    if (given !== undefined) h.items = undefined;
    return react.useState(given === undefined ? initial : given);
  };
  return { ...react, default: { ...react, useState }, useState };
});
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import en from '../../../../../messages/en.json';
import type { ReconciliationKind } from '@/types/platform';
import { PlatformRoleProvider } from '../../_components/platform-role';
import PlatformBillingPage from './page';

const REFETCH: Record<ReconciliationKind, boolean> = { event_error: true, intent_unknown: true, invoice_unissued: true, state_mismatch: true, shared_razorpay_key: false,
  wallet_mismatch: false, wallet_left: false, topup_amount: false, topup_second_payment: false, topup_unknown: false, topup_not_credited: false,
  topup_refund_unrecorded: false, topup_dispute: false, line_left: false, line_rent_unpaid: false, line_provider_mismatch: false };

function page(kind: string, detail: Record<string, unknown> = {}, status = 'open') {
  h.items = [{ id: 'i1', accountId: '11111111-1111-4111-8111-111111111111', accountName: 'Acme', kind, sourceRef: 'x', detail, status,
    openedAt: '2026-12-23T09:00:00.000Z', resolvedAt: null, resolvedByEmail: null, resolutionNote: null }];
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" now={new Date('2026-12-23T10:00:00Z')} onError={(error) => { throw error; }}>
      <PlatformRoleProvider role="billing"><PlatformBillingPage /></PlatformRoleProvider>
    </NextIntlClientProvider>);
}

it.each(Object.entries(REFETCH))('%s: named in words; re-fetch offered: %s', (kind, refetch) => {
  const html = page(kind);
  expect(html).toContain('Mark resolved');
  expect(html.includes('Re-fetch from provider</button>')).toBe(refetch);
});

describe('items about phone numbers (ca3-b)', () => {
  const CHECK_FIRST = 'Before giving a number back, check that no live line uses it.', GONE = 'this number is not rented any more';
  const left = (over: Record<string, unknown> = {}) => ({ reason: 'removed', to_do: 'Still rented. Give the number back in the Plivo console.', place: 'expected', last4: '0042', ...over });

  it('every line_left item says what to do, where the number is, and to look for a live line first', () => {
    const html = page('line_left', left());
    expect(html.match(/Give the number back in the Plivo console/g)).toHaveLength(1);
    expect(html).toContain('In the linked sub-account');
    for (const place of ['expected', 'main_account', 'other_subaccount', 'not_found', 'unreadable', 'not_read', 'in_use_here', 'given_back', 'deletion_cancelled']) {
      const shown = page('line_left', left({ place }));
      expect(shown, place).toContain(CHECK_FIRST);
      expect(shown, place).not.toContain(`>${place}<`);
    }
    expect(page('line_left', {}, 'resolved')).toContain(CHECK_FIRST);
    expect(page('wallet_left', left())).not.toContain(CHECK_FIRST);
  });

  it('after an erasure names every place where the number was seen before', () => {
    expect(page('line_left', left({ reason: 'purged', place: 'not_read', seen_before: ['SAOTHER001', 'main_account'] })))
      .toMatch(/>Seen before<\/dt><dd[^>]*>SAOTHER001, In our main account</);
  });

  it('beside "Mark resolved" says what resolving means, only where it confirms that the number is gone', () => {
    const gone = left({ reason: 'not_found', place: 'not_found' }), html = page('line_left', gone);
    expect(html).toContain(GONE);
    expect(html).toMatch(/<button[^>]*aria-describedby="gone-hint-i1"/);
    for (const other of [{ ...gone, ended_at: '2026-12-22T09:00:00.000Z' }, { ...gone, place: 'given_back' }, left({ place: 'not_found' })]) expect(page('line_left', other)).not.toContain(GONE);
    expect(page('line_left', gone, 'resolved')).not.toContain(GONE);
  });

  it('the other kinds say what to do too', () => {
    expect(page('line_provider_mismatch', { reason: 'kyc', kyc_status: 'expired' })).toContain('Plivo no longer accepts the approval');
    expect(page('line_provider_mismatch', { reason: 'busy', busy_line_id: 'l1' })).toContain('all ended as busy');
    const moved = page('line_provider_mismatch', { reason: 'number', found: 'main_account' });
    expect(moved).toContain('Plivo does not show this number in the sub-account linked');
    expect(moved).toContain('In our main account');
    expect(page('line_provider_mismatch', { reason: 'number', found: 'SAOTHER001' })).toContain('SAOTHER001');
    const over = page('line_provider_mismatch', { reason: 'number', found: 'main_account', ended_at: '2026-12-22T09:00:00.000Z' });
    expect(over).toContain('This is over. Nothing to do: resolve this item.');
    expect(over).not.toContain('Check the number and the link');
    expect(moved).not.toContain('This is over.');
    expect(page('line_rent_unpaid')).toContain('A number that was given back cannot be got back.');
  });
});
