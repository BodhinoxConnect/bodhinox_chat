'use client';

// Appointments: the Schedule (Today / Week / List in ?view=, with what needs attention and the follow-up
// tasks). Services, Team (staff and hours, holidays, locations) and Booking settings (booking pages, messages
// and reminders, leads) open from the header's "..." menu as ?tab= panels with a way back to the schedule, so
// ?tab= links keep working. The booking sheet opens from ?id=<id> (staff
// notifications, payments and contact cards link there). Old ?tab= values (tasks, staff, locations,
// exceptions, pages) are replaced by their new tab and scrolled to their section.
// Every member can read; agents and above book and change appointments (appointments.manage); admins and
// above configure (appointments.settings). The server enforces roles, permissions and the plan; the UI
// only hides what a role can never do.

import { Suspense, useCallback, useEffect, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ChevronLeft, Clock, Plus, Settings2, Users } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { FeatureLocked } from '@/components/billing/feature-locked';
import { AppointmentSheet } from '@/components/appointments/appointment-sheet';
import { BookingPagesPanel } from '@/components/appointments/booking-pages-panel';
import { ExceptionsPanel } from '@/components/appointments/exceptions-panel';
import { GoogleCalendarCard } from '@/components/appointments/google-calendar-card';
import { GoogleCalendarCard as GoogleCalendarPreview } from '@/components/pipelines/preview/sales-preview';
import { LocationsPanel } from '@/components/appointments/locations-panel';
import { NewAppointmentDialog } from '@/components/appointments/new-appointment-dialog';
import { ReminderTemplateCard } from '@/components/appointments/reminder-template-card';
import { ScheduleView } from '@/components/appointments/schedule-view';
import { ServicesPanel } from '@/components/appointments/services-panel';
import { DealStageCard, SettingsPanel } from '@/components/appointments/settings-panel';
import { StaffPanel } from '@/components/appointments/staff-panel';
import { TasksPanel } from '@/components/appointments/tasks-panel';
import {
  abilitiesFor, parseView, resolveTab, useAppointmentConfig,
  type AppointmentScreenTab, type ScheduleViewName,
} from '@/components/appointments/shared';
import { useAuth } from '@/hooks/use-auth';
import { planAllows, usePlan } from '@/lib/billing/client';

/** The heading over each panel that opens from the "..." menu. */
const PANEL_TITLE = { services: 'tabs.services', team: 'tabs.team', settings: 'screen.bookingSettings' } as const satisfies Record<Exclude<AppointmentScreenTab, 'schedule'>, string>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export default function AppointmentsPage() {
  return (
    <Suspense fallback={null}>
      <AppointmentsContent />
    </Suspense>
  );
}

/** A scroll target for old ?tab= links. The title is left out where the panel inside has its own heading. */
function Section({ id, title, children }: { id: string; title?: string; children: React.ReactNode }) {
  return (
    <section id={`appt-section-${id}`} className="scroll-mt-20 space-y-3">
      {title && <h2 className="text-title-3 font-semibold">{title}</h2>}
      {children}
    </section>
  );
}

function AppointmentsContent() {
  const t = useTranslations('Appointments');
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const { accountRole } = useAuth();
  // On a plan without appointments (the shell shows the notice above): existing bookings stay
  // viewable, cancellable and closable; new bookings, reschedules and configuration are hidden.
  const locked = !planAllows(usePlan(), 'appointments');
  const roleAbilities = abilitiesFor(accountRole);
  const abilities = locked ? { ...roleAbilities, settings: false, book: false } : roleAbilities;
  const { config, reload } = useAppointmentConfig();
  const [refreshKey, setRefreshKey] = useState(0);
  const [creating, setCreating] = useState(false);
  // A day and time clicked on the week calendar, offered first in the booking dialog.
  const [preferred, setPreferred] = useState<{ date: string; time: string } | null>(null);
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the default view depends on the screen, known only in the browser
    setPhone(window.matchMedia('(max-width: 699px)').matches);
  }, []);

  const resolved = resolveTab(params.get('tab'));
  const tab = resolved.tab;
  const view = parseView(params.get('view'), phone);
  const rawId = params.get('id');
  const openId = rawId && UUID.test(rawId) ? rawId : null;

  const navigate = useCallback((next: { tab?: AppointmentScreenTab; id?: string | null; view?: ScheduleViewName }) => {
    const q = new URLSearchParams(params.toString());
    if (next.tab) q.set('tab', next.tab);
    if (next.view) q.set('view', next.view);
    if (next.id === null) q.delete('id');
    else if (next.id) q.set('id', next.id);
    router.replace(`${pathname}?${q.toString()}`, { scroll: false });
  }, [params, pathname, router]);

  // An old ?tab= link: replace it with the new tab, then show the section it meant.
  const legacySection = resolved.legacy ? resolved.section : null;
  useEffect(() => {
    if (!resolved.legacy) return;
    navigate({ tab: resolved.tab });
    if (legacySection) {
      const timer = setTimeout(() => document.getElementById(`appt-section-${legacySection}`)?.scrollIntoView({ block: 'start' }), 300);
      return () => clearTimeout(timer);
    }
  }, [resolved.legacy, resolved.tab, legacySection, navigate]);

  const changed = useCallback(() => setRefreshKey((k) => k + 1), []);
  const configChanged = useCallback(() => {
    void reload();
    changed();
  }, [reload, changed]);
  const newBooking = () => { setPreferred(null); setCreating(true); };

  const primaryAction = config.state === 'ready' && abilities.manage && !locked
    ? <Button type="button" onClick={newBooking}><Plus className="size-4" aria-hidden />{t('screen.newBooking')}</Button>
    : undefined;
  const moreActions = config.state === 'ready' ? [
    { label: t('tabs.services'), icon: Clock, onSelect: () => navigate({ tab: 'services' }) },
    { label: t('tabs.team'), icon: Users, onSelect: () => navigate({ tab: 'team' }) },
    { label: t('screen.bookingSettings'), icon: Settings2, onSelect: () => navigate({ tab: 'settings' }) },
  ] : undefined;

  // A setup page: its name with a back arrow, and its own Add button instead of "Add appointment".
  const setupHead = (add?: React.ReactNode) => (
    <PageHeader titleInBar className="mb-0" title={t('title')} primaryAction={add} moreActions={moreActions}>
      {tab !== 'schedule' && (
        <>
          <Button type="button" variant="ghost" size="icon" aria-label={t('screen.backToSchedule')} onClick={() => navigate({ tab: 'schedule' })}>
            <ChevronLeft className="size-4 rtl:rotate-180" aria-hidden />
          </Button>
          <h2 className="text-title-3 font-semibold">{t(PANEL_TITLE[tab])}</h2>
        </>
      )}
    </PageHeader>
  );

  return (
    <div data-support-area="appointments" className="space-y-5">
      {/* The schedule draws its own header (the view switch, the dates and these actions share one row), and so do the services. */}
      {config.state !== 'ready' ? <PageHeader titleInBar className="mb-0" title={t('title')} /> : (tab === 'team' || tab === 'settings') && setupHead()}

      {config.state === 'loading' && <PageLoading />}
      {config.state === 'failed' && <InlineError message={t('loadFailed')} onRetry={() => void reload()} />}
      {/* The server refused the configuration reads (402) before the plan was known here. */}
      {config.state === 'unavailable' && !locked && <FeatureLocked feature="appointments" />}

      {config.state === 'ready' && (
        <>
          {!abilities.manage && <p className="text-footnote text-muted-foreground">{t('readOnly')}</p>}
          <div className="space-y-2">
            {tab === 'schedule' && <div className="space-y-8">
              <ScheduleView title={t('title')} primaryAction={primaryAction} moreActions={moreActions} config={config.config} abilities={abilities} refreshKey={refreshKey}
                view={view} onViewChange={(v) => navigate({ view: v })} onChanged={changed}
                onOpen={(id) => navigate({ id })} onNew={newBooking}
                onSlot={(date, time) => { setPreferred({ date, time }); setCreating(true); }} />
              <Section id="attention">
                <TasksPanel canManage={abilities.manage} onOpenAppointment={(id) => navigate({ id })} />
              </Section>
            </div>}
            {tab === 'services' && <div>
              <ServicesPanel head={setupHead} config={config.config} canEdit={abilities.settings} onChanged={configChanged} />
            </div>}
            {tab === 'team' && <div className="space-y-8">
              {/* P4 UI preview: the sample card, only while the real one is off. */}
              {(config.config.googleCalendar ?? 'off') === 'off' && <GoogleCalendarPreview />}
              <GoogleCalendarCard canEdit={abilities.manage && !locked} mode={config.config.googleCalendar ?? 'off'} refreshKey={refreshKey} />
              <Section id="staff">
                <StaffPanel config={config.config} canEdit={abilities.settings} onChanged={configChanged} />
              </Section>
              <Section id="exceptions">
                <ExceptionsPanel config={config.config} canEdit={abilities.settings} />
              </Section>
              <Section id="locations">
                <LocationsPanel config={config.config} canEdit={abilities.settings} onChanged={configChanged} />
              </Section>
            </div>}
            {tab === 'settings' && <div className="space-y-8">
              <Section id="pages">
                <BookingPagesPanel config={config.config} canEdit={abilities.settings} />
              </Section>
              <Section id="messages">
                <SettingsPanel canEdit={abilities.settings} config={config.config} />
                <ReminderTemplateCard canEdit={abilities.settings} />
              </Section>
              <Section id="deals" title={t('screen.settingsDeals')}>
                <DealStageCard canEdit={abilities.settings} />
              </Section>
            </div>}
          </div>

          <AppointmentSheet id={openId} config={config.config} abilities={abilities}
            onClose={() => navigate({ id: null })} onChanged={changed} />
          {abilities.manage && (
            <NewAppointmentDialog open={creating} onOpenChange={setCreating} config={config.config} preferred={preferred}
              onBooked={(id) => { changed(); navigate({ id }); }} />
          )}
        </>
      )}
    </div>
  );
}
