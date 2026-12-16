import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import messages from '../../../../messages/en.json';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));

import { CoexistenceStatus } from './numbers-list';
import type { PhoneAppActivity } from '@/lib/whatsapp/phone-app-activity';

const render = (phone_app: PhoneAppActivity | null) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages}>
    <CoexistenceStatus coexistence={{ onboarded_at: '2027-01-01T00:00:00.000Z', contacts: 'complete', history: 'complete', history_progress: 100, phone_app }} />
  </NextIntlClientProvider>);
const activity = (days: number, level: PhoneAppActivity['level'], seen = true): PhoneAppActivity =>
  ({ last_seen_at: '2027-01-02T00:00:00.000Z', seen, days, level });
const NOTE = 'We cannot see when the app is simply opened';

describe('CoexistenceStatus phone-app activity (v1.1-e)', () => {
  it.each([[0, 'ok', 'today'], [3, 'ok', '3 days ago'], [10, 'warn', '10 days ago'], [13, 'danger', '13 days ago'],
    [14, 'ok', '14 days ago'], [40, 'ok', '40 days ago']] as const)(
    'shows %i days as %s', (days, level, text) => {
      const html = render(activity(days, level));
      expect(html).toContain(`Last activity from the phone app: ${text}`);
      expect(html).toContain(`data-level="${level}"`);
      expect(html.includes('role="status"')).toBe(level !== 'ok');
      expect(html).toContain(NOTE);
    });

  it('says when nothing was seen since the connection', () => {
    const html = render(activity(1, 'ok', false));
    expect(html).toContain('No activity from the phone app seen since this number was connected 1 day ago');
    expect(html).toContain(NOTE);
  });

  it('adds nothing once the connection ended', () => {
    const html = render(null);
    expect(html).not.toContain('whatsapp-number-phone-app-activity');
    expect(html).not.toContain(NOTE);
    expect(html).toContain('at least every 14 days');
  });
});
