import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ effects: [] as { run: () => void; deps?: readonly unknown[] }[] }));
// Effects do not run in a static render: they are noted here, so a test can see when one would run again.
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  return { ...react, useEffect: (run: () => void, deps?: readonly unknown[]) => { h.effects.push({ run, deps }); } };
});

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn(async () => new Response('{}', { status: 200 })) }));
vi.mock('@/lib/data/client', () => ({ createClient: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useSearchParams: () => new URLSearchParams() }));

import en from '../../../messages/en.json';
import type { CalendarConnectionDto } from '@/lib/integrations/google-calendar/connection';
import { CalendarLine, MeetActions } from './appointment-sheet';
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
    expect(card(connected)).not.toContain(t.reconnect);
    const noMeet = card({ ...connected, meet_permission_missing: true });
    expect(noMeet).toContain(t.meetPermission);
    expect(noMeet).toContain(t.reconnect);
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
    expect(render(<ConfirmProvider><GoogleCalendarCard canEdit mode="off" refreshKey={0} /></ConfirmProvider>)).toBe('');
  });

  it('shows the notes in full, also on a phone', () => {
    const row = /<div data-slot="grouped-row"[^>]*>/.exec(card({ ...connected, is_practitioner: false }))?.[0];
    expect(row).toContain('truncate]:whitespace-normal');
  });

  it('asks again when the practitioners changed', async () => {
    const { authFetch } = await import('@/lib/auth/client');
    const loads = (refreshKey: number) => {
      h.effects = [];
      render(<ConfirmProvider><GoogleCalendarCard canEdit mode="on" refreshKey={refreshKey} /></ConfirmProvider>);
      return h.effects.filter(({ run }) => {
        vi.mocked(authFetch).mockClear();
        run();
        return vi.mocked(authFetch).mock.calls.length > 0;
      });
    };
    const [before] = loads(1), [after] = loads(2);
    expect(before.deps).toContain(1);
    expect(after.deps).toContain(2);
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

describe('Google Meet link on the appointment sheet', () => {
  const m = en.Appointments.meet;
  const view = (state: 'none' | 'pending' | 'ready' | 'failed', error_code: string | null = null, own_link = false, canAct = true) =>
    render(<MeetActions meet={{ state, error_code, own_link }} canAct={canAct} busy={false} onAction={noop} />);
  it('offers a link for an older booking, and what to do when one could not be made', () => {
    expect(render(<MeetActions meet={undefined} canAct busy={false} onAction={noop} />)).toBe('');
    for (const state of ['pending', 'ready'] as const) expect(view(state)).toBe('');
    expect(view('none')).toContain(m.make);
    expect(view('none', null, false, false)).toBe('');
    expect(view('none')).not.toContain(m.useOwnLink);
    expect(view('none', null, true)).toContain(m.useOwnLink);
    const failed = view('failed', 'meet_pending', true);
    for (const text of [m.failed, m.tryAgain, m.useOwnLink]) expect(failed).toContain(text);
    expect(view('failed', 'meet_pending')).not.toContain(m.useOwnLink);
    expect(view('failed', 'meet_permission')).toContain(m.permission);
    expect(view('failed', 'no_calendar')).toContain(m.noCalendar);
    expect(view('failed', 'meet_pending', true, false)).not.toContain('<button');
  });
});
