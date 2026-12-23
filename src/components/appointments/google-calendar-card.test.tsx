import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn(async () => new Response('{}', { status: 200 })) }));
vi.mock('@/lib/data/client', () => ({ createClient: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useSearchParams: () => new URLSearchParams() }));

import en from '../../../messages/en.json';
import type { CalendarConnectionDto } from '@/lib/integrations/google-calendar/connection';
import { CalendarLine } from './appointment-sheet';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { CALENDAR_OUTCOMES, CalendarCardView, GoogleCalendarCard } from './google-calendar-card';

const noop = () => {};
const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>);
const off: CalendarConnectionDto = { available: false, reason: 'flag_off', connected: false, status: null, google_email: null, connected_at: null,
  is_practitioner: false, last_read_error_at: null };
const on: CalendarConnectionDto = { ...off, available: true, reason: null, is_practitioner: true };
const connected: CalendarConnectionDto = { ...on, connected: true, status: 'active', google_email: 'me@gmail.example', connected_at: '2027-01-01T00:00:00Z' };
const card = (state: CalendarConnectionDto | null, loadFailed = false) =>
  render(<CalendarCardView state={state} loadFailed={loadFailed} onConnect={noop} onDisconnect={noop} onRetry={noop} />);
const t = en.Integrations.googleCalendar;

describe('Google Calendar card', () => {
  it('leaves nothing on the page while loading or switched off', () => {
    expect(card(null)).toBe('');
    expect(card(off)).toBe('');
  });

  it('offers to connect, then shows the account', () => {
    expect(card(on)).toContain(t.connect);
    const html = card(connected);
    expect(html).toContain('Connected as me@gmail.example');
    expect(html).toContain(t.statusConnected);
    expect(html).not.toContain(t.notLinked);
  });

  it('says what is wrong', () => {
    expect(card({ ...connected, is_practitioner: false })).toContain(t.notLinked);
    expect(card({ ...connected, last_read_error_at: '2027-01-02T00:00:00Z' })).toContain(t.readFailed);
    const lost = card({ ...connected, connected: false, status: 'error' });
    expect(lost).toContain(t.statusAttention);
    expect(lost).toContain(t.reconnect);
    expect(card({ ...connected, available: false, connected: false })).toContain(t.unavailable);
    expect(card(null, true)).toContain(t.loadFailed);
  });

  it('shows a viewer only a connection they can remove', () => {
    const view = (state: CalendarConnectionDto) => render(<CalendarCardView state={state} canConnect={false} onConnect={noop} onDisconnect={noop} onRetry={noop} />);
    expect(view(on)).toBe('');
    const html = view({ ...connected, connected: false, status: 'error' });
    expect(html).toContain('Connected as me@gmail.example');
    expect(html).not.toContain(t.reconnect);
  });

  it('is not there, and asks nothing, while the feature was never set up', () => {
    expect(render(<ConfirmProvider><GoogleCalendarCard canEdit mode="off" /></ConfirmProvider>)).toBe('');
  });

  it('has a text for every outcome', () => {
    expect(Object.keys(t.errors).sort()).toEqual([...CALENDAR_OUTCOMES, 'generic'].sort());
  });
});

describe('calendar line of the appointment sheet', () => {
  it('shows only a finished or failed event', () => {
    const c = en.Appointments.googleCalendar;
    expect(render(<CalendarLine calendar={{ state: 'active', error_code: null }} />)).toContain(c.inCalendar);
    expect(render(<CalendarLine calendar={{ state: 'error', error_code: 'http_403' }} />)).toContain(c.notInCalendar);
    for (const calendar of [null, undefined, { state: 'pending' as const, error_code: null }, { state: 'deleted' as const, error_code: null }])
      expect(render(<CalendarLine calendar={calendar} />)).toBe('');
  });
});
