// v1.2-e: a webhook its receiver unsubscribed (HTTP 410) says so, not that deliveries kept failing.
import React from 'react';
import { readFileSync } from 'node:fs';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
const auth = vi.hoisted(() => ({ role: 'admin' }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountRole: auth.role, profileLoading: false }) }));

import { StoredDeliveries, WebhookResendButton, WebhookSuccessRate } from './webhook-resend-button';
import { WebhookDisabledNotice } from './webhooks-settings';

const messages = JSON.parse(readFileSync('messages/en.json', 'utf8'));
const notice = (reason: string | null) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><WebhookDisabledNotice date="1 Jan 2027" reason={reason} /></NextIntlClientProvider>);

it('tells an unsubscribed receiver from a failing one', () => {
  expect(notice('receiver_gone')).toContain('HTTP 410');
  expect(notice('receiver_gone')).not.toContain('24 hours');
  for (const reason of ['sustained_failure', null]) {
    expect(notice(reason)).toContain('24 hours');
    expect(notice(reason)).not.toContain('HTTP 410');
  }
});

const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">{node}</NextIntlClientProvider>);

it('shows the success rate only with deliveries, and 100% only when all got through (v1.3-o)', () => {
  expect(render(<WebhookSuccessRate stats={undefined} />)).toBe('');
  expect(render(<WebhookSuccessRate stats={{ delivered: 0, total: 0 }} />)).toBe('');
  expect(render(<WebhookSuccessRate stats={{ delivered: 299, total: 300 }} />)).toContain('99% delivered (299 of 300 recent)');
  expect(render(<WebhookSuccessRate stats={{ delivered: 3, total: 3 }} />)).toContain('100% delivered');
});

it('offers Resend to admins, and a queued one cannot be pressed (v1.3-o)', () => {
  const button = (state: 'available' | 'queued') => render(<WebhookResendButton endpointId="e" deliveryId="d" state={state} onQueued={() => {}} />);
  expect(button('available')).toContain('Resend');
  expect(button('available')).not.toContain('disabled=""');
  expect(button('queued')).toContain('Queued');
  expect(button('queued')).toContain('disabled=""');
  auth.role = 'agent';
  expect(button('available')).toBe('');
  auth.role = 'admin';
});

it('lists stored failed deliveries that left the log, each with its own Resend (v1.3-o)', () => {
  const stored = (rows: React.ComponentProps<typeof StoredDeliveries>['rows']) =>
    render(<StoredDeliveries endpointId="e" rows={rows} formatTime={(iso) => `at ${iso}`} onQueued={() => {}} />);
  expect(stored([])).toBe('');
  const row = { event: 'message.received', created_at: '2027-01-01T00:00:00.000Z' };
  const html = stored([{ ...row, delivery_id: 'evt-1', resend: 'available' }, { ...row, delivery_id: 'evt-2', resend: 'queued' }]);
  for (const text of ['Older failed deliveries', 'evt-1', 'evt-2', 'message.received', 'at 2027-01-01', 'Resend', 'Queued']) expect(html).toContain(text);
  expect(html.match(/ disabled=""/g)).toHaveLength(1);
});
