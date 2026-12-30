'use client';

/**
 * The customer's booking status page (design section 5.4). Shows business,
 * service, practitioner, place, local time with its zone, status and price;
 * never the customer's name, phone or notes, because these links get
 * forwarded. Cancel and change time only before the workspace's cutoff.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { CalendarX, ExternalLink, Loader2 } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { AppointmentStatusBadge } from '@/components/appointments/appointment-status-badge';
import { SlotPicker } from '@/components/appointments/slot-picker';
import { googleCalendarUrl } from '@/lib/appointments/calendar';
import { isValidTimeZone, zoneLabel } from '@/lib/appointments/time';
import type { Slot } from '@/lib/appointments/types';
import { cn } from '@/lib/utils';
import {
  bookingApi, errorCode, formatWhen, shiftWindow, slotDates, todayIn, WINDOW_DAYS,
  type ManageView, type PublicErrorCode, type PublicSlot,
} from './api';
import { icsPath, priceText } from './flow-helpers';
import {
  BookingHeader, BottomBar, CalendarButtons, InfoRow, TAP, ZoneSwitch, type ZoneChoice,
} from './parts';
import { formatWhenZoned, locationWindow, sameClock, slotsInZone, windowInstants, windowWith } from './visitor-time';
import { EmptyState } from '@/components/ui/empty-state';
import { GroupedList } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';

type Mode = 'view' | 'cancel' | 'reschedule';

export function ManageBooking({ token }: { token: string }) {
  const t = useTranslations('BookingManage');
  const tp = useTranslations('BookingPublic');
  const locale = useLocale();
  const [view, setView] = useState<ManageView | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'not_found' | 'error'>('loading');
  const [loadKey, setLoadKey] = useState(0);
  const [mode, setMode] = useState<Mode>('view');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PublicErrorCode | null>(null);
  const [notice, setNotice] = useState<'cancelled' | 'rescheduled' | null>(null);
  const [windowFrom, setWindowFrom] = useState<string | null>(null);
  const [slots, setSlots] = useState<PublicSlot[]>([]);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [slot, setSlot] = useState<PublicSlot | null>(null);
  /** When the view was loaded: "is it over" is judged against this, not the render clock. */
  const [loadedAt, setLoadedAt] = useState(0);

  useEffect(() => {
    let live = true;
    bookingApi.manage(token)
      .then((data) => { if (live) { setView(data); setLoadedAt(Date.now()); setLoadState('ready'); } })
      .catch((e) => { if (live) setLoadState(errorCode(e) === 'not_found' ? 'not_found' : 'error'); });
    return () => { live = false; };
  }, [token, loadKey]);

  const [zoneChoice, setZoneChoice] = useState<ZoneChoice>('mine');
  /** Only the newest slots answer counts. */
  const request = useRef(0);
  // The zone the customer booked in (backlog 330 b), unless this browser does not know its name.
  const ownZone = view?.customerTimezone && view.customerTimezone !== view.timezone && isValidTimeZone(view.customerTimezone)
    ? view.customerTimezone : null;
  // Free times are read and shown by the location's zone of now, not the one saved with the booking.
  const locationZone = view?.locationTimezone ?? 'UTC';
  const zoneFor = (choice: ZoneChoice) => (ownZone && choice === 'mine' ? ownZone : locationZone);
  const shownZone = zoneFor(zoneChoice);
  const today = useMemo(() => (view ? todayIn(shownZone) : null), [view, shownZone]);
  const ended = view ? Date.parse(view.endAt) <= loadedAt : false;

  const loadSlots = useCallback(async (from: string, zone: string, kept: PublicSlot | null = null) => {
    const mine = ++request.current;
    setSlotsLoading(true);
    setError(null);
    if (!kept) setSlot(null);
    try {
      const own = zone !== locationZone;
      const data = await bookingApi.manageSlots(token, own ? locationWindow(from, zone, locationZone) : { from, days: WINDOW_DAYS });
      if (mine !== request.current) return;
      const list = own ? slotsInZone(data.slots, zone, from) : data.slots;
      const same = kept ? list.find((s) => s.startAt === kept.startAt) ?? null : null;
      setSlots(list);
      setSelectedDate(same?.localDate ?? slotDates(list)[0] ?? null);
      setSlot(same);
    } catch (e) {
      if (mine !== request.current) return;
      setSlots([]);
      setSlot(null);
      setSelectedDate(null);
      const code = errorCode(e);
      setError(code === 'not_found' ? 'error' : code);
    } finally {
      if (mine === request.current) setSlotsLoading(false);
    }
  }, [token, locationZone]);

  function openReschedule() {
    if (!today) return;
    setMode('reschedule');
    setNotice(null);
    setWindowFrom(today);
    void loadSlots(today, shownZone);
  }

  function pageDates(by: number) {
    if (!windowFrom || !today) return;
    const next = shiftWindow(windowFrom, by);
    const from = next < today ? today : next;
    setWindowFrom(from);
    void loadSlots(from, shownZone);
  }

  /** The other clock for the same dates; the chosen time stays. */
  function switchZone(choice: ZoneChoice) {
    if (choice === zoneChoice) return;
    const zone = zoneFor(choice);
    const first = todayIn(zone);
    const wanted = windowWith(windowFrom ?? first, zone, slot?.startAt);
    const from = wanted > first ? wanted : first;
    setZoneChoice(choice);
    setWindowFrom(from);
    void loadSlots(from, zone, slot);
  }

  async function change(action: 'cancel' | 'reschedule') {
    if (!view) return;
    setBusy(true);
    setError(null);
    try {
      const next = await bookingApi.change(token, {
        action, expectedVersion: view.version, ...(action === 'reschedule' && slot ? { startAt: slot.startAt } : {}),
      });
      setView(next);
      setLoadedAt(Date.now());
      setMode('view');
      setNotice(action === 'cancel' ? 'cancelled' : 'rescheduled');
    } catch (e) {
      const code = errorCode(e);
      setError(code === 'not_found' ? 'error' : code);
      if (action === 'reschedule' && code === 'slot_unavailable' && windowFrom) void loadSlots(windowFrom, shownZone);
    } finally {
      setBusy(false);
    }
  }

  if (loadState === 'loading') return <PageLoading rows={4} className="w-full max-w-lg" />;
  if (loadState !== 'ready' || !view) {
    return loadState === 'not_found'
      ? <EmptyState icon={CalendarX} title={t('notFound')} className="w-full max-w-lg" />
      : <InlineError message={t('error')} className="w-full max-w-lg" onRetry={() => { setLoadState('loading'); setLoadKey((k) => k + 1); }} />;
  }

  const price = priceText(view.priceMinor, view.currency, locale, tp('free'));
  const zone = zoneLabel(new Date(view.startAt), ownZone ?? view.timezone, locale);
  const businessTime = ownZone && !sameClock(ownZone, view.timezone, [view.startAt]) ? formatWhenZoned(view.startAt, view.timezone, locale) : null;
  const dates = slotDates(slots);
  const place = view.online ? null : [view.location?.name, view.location?.address].filter(Boolean).join(', ') || null;
  const calendar = view.status === 'confirmed' && !ended;
  const google = calendar ? googleCalendarUrl({
    title: `${view.serviceName} · ${view.businessName}`, start: view.startAt, end: view.endAt, location: place,
    url: typeof window === 'undefined' ? null : `${window.location.origin}/my-booking/${token}`,
  }) : null;

  return (
    <div className="w-full max-w-lg space-y-6">
      <BookingHeader subtitle={view.businessName} title={mode === 'reschedule' ? t('chooseNewTime') : t('title')}
        onBack={mode === 'reschedule' ? () => { setMode('view'); setError(null); } : undefined} backLabel={tp('back')} />
      {notice && <p className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-sm" role="status">{t(notice)}</p>}
      {error && <InlineError className="py-4" message={tp(`errors.${error}`)} />}

      {mode !== 'reschedule' && (
        <GroupedList>
          <InfoRow label={t('status')}><AppointmentStatusBadge status={view.status} /></InfoRow>
          <InfoRow label={t('service')}>{view.serviceName}</InfoRow>
          {view.practitioner && <InfoRow label={t('practitioner')}>{view.practitioner}</InfoRow>}
          <InfoRow label={t('location')}>
            {view.online ? t('online') : view.location?.name}
            {!view.online && view.location?.address && <span className="text-muted-foreground block text-xs">{view.location.address}</span>}
          </InfoRow>
          <InfoRow label={t('when')} testId="booking-when">
            {formatWhen(view.startAt, ownZone ?? view.timezone, locale)}
            <span className="text-muted-foreground block text-xs">{tp('timesShownIn', { zone })}</span>
            {businessTime && <span className="text-muted-foreground block text-xs">{tp('businessTimeIs', { when: businessTime })}</span>}
          </InfoRow>
          {price && <InfoRow label={t('price')}>{price}</InfoRow>}
        </GroupedList>
      )}

      {mode === 'view' && view.meetingUrl && (
        <a href={view.meetingUrl} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants(), TAP, 'w-full')}>
          <ExternalLink className="size-4" />
          {t('meetingLink')}
        </a>
      )}
      {mode === 'view' && view.meetingLinkLater && <p className="text-muted-foreground px-1 text-sm">{t('meetingLinkLater')}</p>}
      {/* Inside the link window but the online meeting is not ready yet (being created, or staff will send it). */}
      {mode === 'view' && view.online && view.status === 'confirmed' && !view.meetingUrl && !view.meetingLinkLater && !ended && (
        <p className="text-muted-foreground px-1 text-sm" data-testid="meeting-link-pending">{tp('meetingLinkPending')}</p>
      )}

      {mode === 'view' && google && <CalendarButtons icsHref={icsPath(token)} googleHref={google} />}

      {view.status === 'confirmed' && !view.canChange && <p className="text-muted-foreground px-1 text-sm">{t('cutoffPassed')}</p>}

      {view.canChange && mode === 'view' && (
        <>
          <BottomBar>
            <Button type="button" variant="ghost" className={cn(TAP, 'w-full text-destructive sm:w-auto')}
              onClick={() => { setMode('cancel'); setNotice(null); setError(null); }}>
              {t('cancel')}
            </Button>
            {view.canReschedule && (
              <Button type="button" className={cn(TAP, 'w-full sm:w-auto sm:px-8')} onClick={openReschedule}>{t('reschedule')}</Button>
            )}
          </BottomBar>
        </>
      )}

      {view.canChange && mode === 'cancel' && (
        <div className="space-y-3 rounded-xl border bg-card p-4" role="alertdialog" aria-labelledby="cancel-question">
          <p id="cancel-question" className="font-medium">{t('cancelConfirm')}</p>
          <p className="text-muted-foreground text-sm">{t('cancelHelp')}</p>
          <div className="grid gap-2 sm:grid-cols-2">
            <Button type="button" variant="destructive" className={TAP} disabled={busy} onClick={() => void change('cancel')}>
              {busy && <Loader2 className="size-4 animate-spin" />}
              {t('cancel')}
            </Button>
            <Button type="button" variant="outline" className={TAP} disabled={busy} onClick={() => setMode('view')}>{t('keepBooking')}</Button>
          </div>
        </div>
      )}

      {view.canReschedule && mode === 'reschedule' && (
        <>
          {ownZone && windowFrom && !sameClock(ownZone, locationZone, windowInstants(windowFrom, shownZone)) && (
            <ZoneSwitch value={zoneChoice} onChange={switchZone} />
          )}
          <SlotPicker
            dates={dates}
            selectedDate={selectedDate}
            onDateChange={(d) => { setSelectedDate(d); setSlot(null); }}
            slots={slots.filter((s) => s.localDate === selectedDate) as Slot[]}
            selectedStartAt={slot?.startAt ?? null}
            onSelect={(s) => setSlot(s)}
            timeZone={shownZone}
            zonePerTime={!!view.customerTimezone}
            loading={slotsLoading}
            onPreviousDates={windowFrom && today && windowFrom > today ? () => pageDates(-WINDOW_DAYS) : undefined}
            onNextDates={() => pageDates(WINDOW_DAYS)}
            disabled={slotsLoading || busy}
          />
          <BottomBar>
            <Button type="button" className={cn(TAP, 'w-full sm:w-auto sm:px-8')} disabled={!slot || busy} onClick={() => void change('reschedule')}>
              {busy && <Loader2 className="size-4 animate-spin" />}
              {t('saveTime')}
            </Button>
          </BottomBar>
        </>
      )}
    </div>
  );
}
