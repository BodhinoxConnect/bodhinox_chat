import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn(async () => new Response('{}', { status: 200 })) }));
vi.mock('@/lib/data/client', () => ({ createClient: vi.fn() }));
vi.mock('@/components/ui/sheet', () => {
  const pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Sheet: pass, SheetContent: pass, SheetDescription: pass, SheetFooter: pass, SheetHeader: pass, SheetTitle: pass };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

import en from '../../../messages/en.json';
import { CONNECTION_ERRORS, PROBLEMS } from '@/lib/integrations/external-bookings/config';
import type { BookingConnection } from '@/lib/integrations/external-bookings/store';
import { SheetActions } from './appointment-sheet';
import { cardLoad, ConnectForm, ConnectionList, delugeSnippet, ZohoSetup } from './external-bookings-card';
import type { Abilities, AppointmentConfig } from './shared';
import { WeekGrid } from './week-grid';

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>);
const noop = () => {};
const config = { services: [{ id: 's1', name: 'Consultation' }], locations: [{ id: 'l1', name: 'Main office' }] } as unknown as AppointmentConfig;
const row: BookingConnection = {
  id: 'c1', provider: 'calendly', name: 'Sales calls', token_prefix: 'bhk_abcdefgh', enabled: true, service_id: 's1', location_id: 'l1',
  default_country_code: null, phone_field: null, calendly_scope: 'user', created_at: '2027-03-01T00:00:00Z', updated_at: '2027-03-01T00:00:00Z',
  last_received_at: null, last_saved_at: null, last_problem: 'no_phone', last_problem_at: '2027-03-02T10:00:00Z',
};
const t = en.Appointments.externalBookings;

describe('booking apps card', () => {
  it('shows nothing while the switch is off or the member may not manage it, and a retry on a failure', () => {
    for (const status of [401, 402, 403, 404]) expect(cardLoad({ ok: false, status, code: null } as never)).toEqual({ state: 'hidden' });
    expect(cardLoad({ ok: false, status: 503, code: null } as never)).toEqual({ state: 'failed' });
    expect(cardLoad({ ok: true, data: { connections: [row] } } as never)).toEqual({ state: 'ready', connections: [row] });
  });

  it('lists a connection with its service, location, scope and last problem, never its token prefix', () => {
    const html = render(<ConnectionList connections={[row]} config={config} busy={false} onToggle={noop} onEdit={noop} onRemove={noop} />);
    for (const text of ['Sales calls', 'Calendly · Consultation · Main office', t.neverReceived, t.scopeUser, t.problems.no_phone]) expect(html).toContain(text);
    expect(html).not.toContain('bhk_');
    expect(render(<ConnectionList connections={[]} config={config} busy={false} onToggle={noop} onEdit={noop} onRemove={noop} />)).toContain(t.empty);
  });

  it('edits a connection in the connect form: its own settings, never the app or a token', () => {
    expect(render(<ConnectionList connections={[row]} config={config} busy={false} onToggle={noop} onEdit={noop} onRemove={noop} />)).toContain('aria-label="Edit Sales calls"');
    const form = (over: Partial<BookingConnection> = {}, c = config) => <ConnectForm config={c} busy={false} connection={{ ...row, ...over }} onSubmit={noop} />;
    const html = render(form({ default_country_code: '91', phone_field: 'Your number' }));
    for (const text of ['Edit Sales calls', 'value="Sales calls"', 'value="91"', 'value="Your number"', en.Appointments.sheet.save]) expect(html).toContain(text);
    for (const text of [t.token, t.connect + '<', 'role="radio"', t.errors.service_not_found]) expect(html).not.toContain(text);
    // Submitting sends the settings only: no app and no token.
    let sent: Record<string, unknown> | undefined;
    const Submit = () => {
      const node = ConnectForm({ config, busy: false, connection: row, onSubmit: (body) => { sent = body; } });
      (node.props as { onSubmit: (e: unknown) => void }).onSubmit({ preventDefault: noop });
      return null;
    };
    render(<Submit />);
    expect(sent).toEqual({ name: 'Sales calls', service_id: 's1', location_id: 'l1', default_country_code: null, phone_field: null });
    // An archived service is never swapped for another one without a word.
    const archived = { ...config, services: [{ id: 's1', name: 'Consultation', archived_at: '2027-03-01' }, { id: 's2', name: 'Other' }] } as unknown as AppointmentConfig;
    const gone = render(form({}, archived));
    expect(gone).toContain(t.errors.service_not_found);
    // The message belongs to its field, for a screen reader too.
    const field = (id: string) => gone.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`))![0];
    expect(field('extbk-service')).toMatch(/aria-invalid="true"/);
    expect(gone).toContain(`<p id="${field('extbk-service').match(/aria-describedby="([^"]+)"/)![1]}" class="text-xs text-destructive">${t.errors.service_not_found}`);
    expect(field('extbk-location')).not.toMatch(/aria-invalid="|aria-describedby="/);
    expect(gone).toMatch(/<button[^>]*type="submit"[^>]*disabled/);
  });

  it('shows the Zoho address with one script for each event', () => {
    const url = 'https://app.test/api/hooks/bookings/zoho/bhk_x';
    const html = render(<ZohoSetup url={url} />);
    expect(html).toContain(t.urlShownOnce);
    for (const event of ['booked', 'rescheduled', 'cancelled'] as const) {
      expect(html).toContain(t.snippets[event]);
      expect(delugeSnippet(url, event)).toContain(`payload.put("event","${event}");`);
    }
  });

  it('has a text for every problem and error code', () => {
    expect(Object.keys(t.problems).sort()).toEqual([...PROBLEMS].sort());
    expect(Object.keys(t.errors).sort()).toEqual([...CONNECTION_ERRORS].sort());
  });
});

describe('SheetActions', () => {
  const abilities = { manage: true, create: true, settings: true, assign: true } as unknown as Abilities;
  const show = (source: 'staff' | 'calendly', started: boolean, status: 'confirmed' | 'cancelled' = 'confirmed') =>
    render(<SheetActions appointment={{ source, status }} abilities={abilities} started={started} busy={false} onReschedule={noop} onCancel={noop} onOutcome={noop} />);
  const s = en.Appointments.sheet;

  it('offers no reschedule for a booking made in another app, and says that a cancel here does not reach it', () => {
    const html = show('calendly', false);
    expect(html).toContain('Made in Calendly.');
    expect(html).toContain('cancel it in Calendly too');
    expect(html).toContain(`>${s.cancel}<`);
    expect(html).not.toContain(`>${s.reschedule}<`);
    expect(show('staff', false)).toContain(`>${s.reschedule}<`);
    expect(show('staff', false)).not.toContain('Made in');
  });

  it('still records the outcome once it started, and nothing for a closed booking', () => {
    const html = show('calendly', true);
    expect(html).toContain(`>${s.markCompleted}<`);
    expect(html).toContain(`>${s.markNoShow}<`);
    expect(show('calendly', true, 'cancelled')).toBe('');
  });
});

describe('week calendar', () => {
  it('lets staff drag their own bookings, not one made in another app', () => {
    const show = (source: 'staff' | 'zoho_bookings') => render(
      <WeekGrid days={['2027-03-20']} hours={[]} locationId="" today="2027-03-19" staffName={new Map()} onOpen={noop} onMove={noop} now={0}
        rows={[{ id: 'a1', status: 'confirmed', start_at: '2027-03-20T04:30:00Z', end_at: '2027-03-20T05:00:00Z', timezone: 'UTC', local_date: '2027-03-20',
          service_name: 'Consult', service_id: 's1', staff_id: null, location_id: 'l1', contact_id: null, contact_name: null, conversation_id: null, version: 1, source }]} />);
    expect(show('staff')).toContain('data-movable="true"');
    expect(show('zoho_bookings')).not.toContain('data-movable');
  });
});
