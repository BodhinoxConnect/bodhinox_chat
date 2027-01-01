// Settings -> WhatsApp, the numbers as a CSV: one row per number in the words of the page, and
// nothing about a number the member may not work on beyond what the list already names.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import messages from '../../../../messages/en.json';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { toCsvText } from '@/components/analytics/insights/csv';
import { NumbersCsvButton, numbersTable } from './numbers-csv';
import type { WhatsAppNumberDto } from './use-whatsapp-numbers';

const t = createTranslator({ locale: 'en', messages, namespace: 'whatsappNumbers' }) as unknown as Parameters<typeof numbersTable>[1];
const number = (over: Partial<WhatsAppNumberDto> = {}): WhatsAppNumberDto => ({
  id: 'n1', phone_number_id: '1234567890123456', waba_id: '456', display_name: 'Support', display_phone_number: '919876543210',
  status: 'connected', is_default: true, quality_rating: 'GREEN', messaging_limit_tier: 'TIER_1K', name_status: 'APPROVED',
  health_checked_at: null, connected_at: null, created_at: null, removed: false, needs_reconnect: false, accessible: true,
  business_verification_status: 'verified', account_review_status: 'APPROVED', payment_method_status: 'added', ...over,
});
/** The row of one number, by column name. */
const row = (over: Partial<WhatsAppNumberDto> = {}) => {
  const { columns, rows } = numbersTable([number(over)], t, (iso) => iso);
  expect(rows[0]).toHaveLength(columns.length);
  return Object.fromEntries(columns.map((c, i) => [c, rows[0][i]]));
};

describe('numbersTable', () => {
  it('writes each number with its status in words', () => {
    expect(row()).toEqual({
      'Display name': 'Support', 'Phone number': '919876543210', Default: 'Default', 'Number status': 'Connected', 'Quality rating': 'High',
      'Messaging limit': '1K per day', 'Display name review': 'Approved', Business: 'Verified', 'Account review': 'Approved', 'Payment method': 'Added', Problem: '',
    });
  });

  it('leaves the phone, quality and limit of a number outside the member’s access empty, not "Unknown"', () => {
    expect(row({ accessible: false, display_phone_number: null, quality_rating: null, messaging_limit_tier: null }))
      .toMatchObject({ 'Phone number': '', 'Quality rating': '', 'Messaging limit': '' });
    expect(row({ quality_rating: null, messaging_limit_tier: null })).toMatchObject({ 'Quality rating': 'Unknown', 'Messaging limit': 'Unknown' });
  });

  it('says when a number is disconnected or must be reconnected, and names the problem Meta reported', () => {
    expect(row({ removed: true, needs_reconnect: true })['Number status']).toBe('Disconnected');
    expect(row({ status: 'disconnected' })['Number status']).toBe('Disconnected');
    expect(row({ needs_reconnect: true })['Number status']).toBe('Reconnect needed');
    const issue = { event: 'ACCOUNT_VIOLATION', detail: 'SCAM', at: '2027-01-01T00:00:00.000Z', until: null };
    expect(row({ account_issue: issue }).Problem).toMatch(/policy violation.*SCAM/);
    expect(row({ account_issue: { ...issue, until: '2027-02-01T00:00:00.000Z' } }).Problem).toContain('Until 2027-02-01');
    expect(row({ account_issue: { ...issue, event: 'SOMETHING_NEW' } }).Problem).toBe('');
  });

  it('leaves what Meta has not told us empty', () => {
    expect(row({ is_default: false, name_status: null, business_verification_status: null, account_review_status: null, payment_method_status: null }))
      .toMatchObject({ Default: '', 'Display name review': '', Business: '', 'Account review': '', 'Payment method': '' });
    expect(row({ name_status: 'PENDING_REVIEW' })['Display name review']).toBe('In review');
    expect(row({ name_status: 'DECLINED' })['Display name review']).toBe('Declined');
  });

  it('a name that a spreadsheet would run as a formula stays text', () => {
    const { columns, rows } = numbersTable([number({ display_name: '=1+1' })], t, (iso) => iso);
    expect(toCsvText(columns, rows)).toContain("\r\n'=1+1,");
  });
});

describe('NumbersCsvButton', () => {
  const html = (numbers: WhatsAppNumberDto[]) => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages}><NumbersCsvButton numbers={numbers} /></NextIntlClientProvider>);
  it('shows only when there is a number', () => {
    expect(html([])).toBe('');
    expect(html([number()])).toContain('Download CSV');
  });
});
