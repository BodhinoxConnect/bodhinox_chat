// Billing reconciliation: every kind has words, and "Re-fetch from provider" is offered only where a fresh look at the
// subscription can settle the item: not for a shared key and not for the calling balance (ca3-a).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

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

it.each(Object.entries(REFETCH))('%s: named in words; re-fetch offered: %s', (kind, refetch) => {
  h.items = [{ id: 'i1', accountId: '11111111-1111-4111-8111-111111111111', accountName: 'Acme', kind, sourceRef: 'x', detail: {}, status: 'open',
    openedAt: '2026-12-23T09:00:00.000Z', resolvedAt: null, resolvedByEmail: null, resolutionNote: null }];
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" now={new Date('2026-12-23T10:00:00Z')} onError={(error) => { throw error; }}>
      <PlatformRoleProvider role="billing"><PlatformBillingPage /></PlatformRoleProvider>
    </NextIntlClientProvider>);
  expect(html).toContain('Mark resolved');
  expect(html.includes('Re-fetch from provider</button>')).toBe(refetch);
});
