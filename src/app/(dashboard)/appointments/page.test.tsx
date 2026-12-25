// v2.2-g: what the Team tab tells the Google Calendar card. On a plan without appointments a connection could not be saved, so
// the card must not offer one.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ allowed: true, card: vi.fn<(props: Record<string, unknown>) => null>(() => null), empty: () => null }));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key, useLocale: () => 'en' }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }), usePathname: () => '/appointments', useSearchParams: () => new URLSearchParams('tab=team') }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountRole: 'admin' }) }));
vi.mock('@/lib/billing/client', () => ({ usePlan: () => null, planAllows: () => h.allowed }));
vi.mock('@/components/appointments/shared', async (original) => ({
  ...(await original<object>()), useAppointmentConfig: () => ({ config: { state: 'ready', config: { googleCalendar: 'on' } }, reload: vi.fn() }),
}));
vi.mock('@/components/appointments/google-calendar-card', () => ({ GoogleCalendarCard: h.card }));
vi.mock('@/components/appointments/staff-panel', () => ({ StaffPanel: h.empty }));
vi.mock('@/components/appointments/exceptions-panel', () => ({ ExceptionsPanel: h.empty }));
vi.mock('@/components/appointments/locations-panel', () => ({ LocationsPanel: h.empty }));
vi.mock('@/components/appointments/appointment-sheet', () => ({ AppointmentSheet: h.empty }));
vi.mock('@/components/appointments/new-appointment-dialog', () => ({ NewAppointmentDialog: h.empty }));

import AppointmentsPage from './page';

beforeEach(() => h.card.mockClear());

describe('Appointments > Team', () => {
  it.each([[true, true], [false, false]])('plan with appointments %s: the calendar card can connect %s', (allowed, canEdit) => {
    h.allowed = allowed;
    renderToStaticMarkup(<AppointmentsPage />);
    expect(h.card.mock.calls[0][0]).toEqual({ canEdit, mode: 'on', refreshKey: 0 });
  });
});
