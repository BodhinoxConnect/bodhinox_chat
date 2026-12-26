'use client';

/**
 * Services: duration, break, slot step, capacity, price, mode, meeting link
 * (online only), bookable weekdays with the "Monday only" preset, feedback and
 * rebooking follow-ups, and who offers the service where (a shared calendar or
 * named practitioners per location, never both). "Require advance payment"
 * needs a price above zero; the server also checks the store and Razorpay are
 * ready (field payment_required, detail price_required / payments_not_ready).
 */
import { formatMoney } from '@/lib/format/money';
import { Briefcase, Plus } from 'lucide-react';
import { EmptyState } from '@/components/ui/empty-state';
import { FormRow, FormRows } from '@/components/ui/form-rows';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { OptionSelect } from '@/components/ui/option-select';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import type { MeetingLinkKind } from '@/lib/appointments/types';
import { WEEKDAYS } from '@/lib/inbox/working-hours';
import {
  apiRequest, fromMinor, toMinor, useFailureText,
  type AppointmentConfig, type ServiceDto,
} from './shared';

export interface ServiceDraft {
  name: string; mode: 'offline' | 'online'; duration: string; buffer: string; step: string; capacity: string;
  price: string; currency: string; weekdays: number[] | null; meetingUrl: string; feedbackDelay: string; rebookAfter: string;
  paymentRequired: boolean;
  /** Sent only while the daily limit is on. */
  dailyLimit: string;
  /** Sent only while Google Meet links are on. */
  linkKind: MeetingLinkKind;
}

export const EMPTY_SERVICE: ServiceDraft = {
  name: '', mode: 'offline', duration: '30', buffer: '0', step: '', capacity: '1', price: '', currency: '', weekdays: null,
  meetingUrl: '', feedbackDelay: '', rebookAfter: '', paymentRequired: false, dailyLimit: '', linkKind: 'auto',
};

const toDraft = (s: ServiceDto): ServiceDraft => ({
  name: s.name, mode: s.mode, duration: String(s.duration_minutes), buffer: String(s.buffer_minutes),
  step: s.slot_step_minutes == null ? '' : String(s.slot_step_minutes), capacity: String(s.capacity),
  price: fromMinor(s.price_minor, s.currency), currency: s.currency ?? '', weekdays: s.allowed_weekdays,
  meetingUrl: s.meeting_url ?? '', feedbackDelay: s.feedback_delay_minutes == null ? '' : String(s.feedback_delay_minutes),
  rebookAfter: s.rebook_after_days == null ? '' : String(s.rebook_after_days),
  paymentRequired: s.payment_required, dailyLimit: s.daily_limit == null ? '' : String(s.daily_limit),
  linkKind: s.meeting_link_kind ?? 'auto',
});

const optNum = (v: string) => (v.trim() === '' ? null : Number(v));

/** The request body for a draft, or the name of the first invalid field (pure; tested). */
export function serviceBody(d: ServiceDraft): { body: Record<string, unknown> } | { invalid: string } {
  const currency = d.currency.trim().toUpperCase() || null;
  const price = toMinor(d.price, currency);
  if (price === undefined) return { invalid: 'price_minor' };
  if (price !== null && !currency) return { invalid: 'currency' };
  if (d.weekdays && d.weekdays.length === 0) return { invalid: 'allowed_weekdays' };
  if (d.paymentRequired && !(price !== null && price > 0)) return { invalid: 'payment_required' };
  return {
    body: {
      name: d.name.trim(), mode: d.mode, duration_minutes: Number(d.duration), buffer_minutes: Number(d.buffer || 0),
      slot_step_minutes: optNum(d.step), capacity: Number(d.capacity || 1), price_minor: price, currency: price === null ? null : currency,
      allowed_weekdays: d.weekdays,
      meeting_url: d.mode === 'online' && d.meetingUrl.trim() ? d.meetingUrl.trim() : null,
      feedback_delay_minutes: optNum(d.feedbackDelay), rebook_after_days: optNum(d.rebookAfter),
      payment_required: d.paymentRequired,
    },
  };
}

export function ServicesPanel({ config, canEdit, onChanged, head }: {
  config: AppointmentConfig; canEdit: boolean; onChanged: () => void;
  /** The page's header, with this page's own Add button in it. */
  head: (primaryAction?: ReactNode) => ReactNode;
}) {
  const t = useTranslations('Appointments');
  const tDay = useTranslations('Weekdays');
  const locale = useLocale();
  const failureText = useFailureText();
  const [editing, setEditing] = useState<ServiceDto | 'new' | null>(null);
  const [draft, setDraft] = useState<ServiceDraft>(EMPTY_SERVICE);
  const [busy, setBusy] = useState(false);
  const intake = useIntakeForms(canEdit);
  const set = <K extends keyof ServiceDraft>(k: K) => (v: ServiceDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const open = (s: ServiceDto | 'new') => {
    setDraft(s === 'new' ? EMPTY_SERVICE : toDraft(s));
    setEditing(s);
  };

  async function save() {
    const parsed = serviceBody(draft);
    if ('invalid' in parsed) return void toast.error(t(parsed.invalid === 'payment_required' ? 'fieldErrors.price_required' : 'fieldErrors.invalid'));
    setBusy(true);
    const body = {
      ...parsed.body, ...(config.dailyLimit && { daily_limit: optNum(draft.dailyLimit) }),
      ...(config.googleMeet && { meeting_link_kind: draft.mode === 'online' ? draft.linkKind : 'auto' }),
    };
    const r = editing === 'new'
      ? await apiRequest('/api/appointments/services', { method: 'POST', body })
      : await apiRequest(`/api/appointments/services/${(editing as ServiceDto).id}`, { method: 'PATCH', body });
    setBusy(false);
    if (!r.ok) return void toast.error(failureText(r));
    toast.success(t('sheet.saved'));
    setEditing(null);
    onChanged();
  }

  async function archive(s: ServiceDto, archived: boolean) {
    const r = await apiRequest(`/api/appointments/services/${s.id}`, { method: 'PATCH', body: { archived } });
    if (!r.ok) return void toast.error(failureText(r));
    onChanged();
  }

  const toggleDay = (day: number, on: boolean) => {
    const base = draft.weekdays ?? [1, 2, 3, 4, 5, 6, 7];
    const next = on ? [...new Set([...base, day])].sort() : base.filter((d) => d !== day);
    set('weekdays')(next.length === 7 ? null : next);
  };

  // The service being edited, read from the live config so the offerings and intake form show saved changes.
  const current = editing && editing !== 'new' ? config.services.find((x) => x.id === editing.id) ?? editing : null;
  const minutes = new Intl.NumberFormat(locale, { style: 'unit', unit: 'minute', unitDisplay: 'short' });
  // 1 January 2024 is a Monday, day 1.
  const shortDay = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
  const facts = (s: ServiceDto) => [
    t(`services.modes.${s.mode}`),
    minutes.format(s.duration_minutes),
    (s.price_minor != null && s.currency ? formatMoney(s.price_minor, s.currency, { locale }) : '') || t('services.free'),
    ...(s.allowed_weekdays ? [s.allowed_weekdays.map((d) => shortDay.format(new Date(Date.UTC(2024, 0, d)))).join(', ')] : []),
  ].join(' · ');

  return (
    <div data-support-area="appointments.services" className="space-y-4">
      {head(canEdit ? <Button type="button" className="min-h-11 sm:min-h-9" onClick={() => open('new')}><Plus className="size-4" aria-hidden />{t('services.add')}</Button> : undefined)}
      {config.services.length === 0 && <EmptyState icon={Briefcase} title={t('services.empty')} />}
      {config.services.length > 0 && (
        <GroupedList>
          {config.services.map((s) => s.archived_at ? (
            <GroupedListRow key={s.id} title={<span className="text-muted-foreground">{s.name}</span>}
              subtitle={`${t('services.archived')} · ${facts(s)}`}
              trailing={canEdit ? (
                <Button type="button" size="sm" variant="ghost" className="-mr-2 min-h-11 sm:min-h-8" onClick={() => void archive(s, false)}>
                  {t('services.restore')}
                </Button>
              ) : undefined} />
          ) : (
            // Everyone can open a service to see where and with whom it is offered; only admins can change it.
            <GroupedListRow key={s.id} title={s.name} subtitle={facts(s)} onClick={() => open(s)} chevron />
          ))}
        </GroupedList>
      )}

      <Sheet open={editing !== null} onOpenChange={(v) => { if (!v) setEditing(null); }}>
        <SheetContent size="lg" className="overflow-y-auto">
          <SheetHeader className="pr-12"><SheetTitle>{editing === 'new' ? t('services.add') : current?.name ?? t('services.title')}</SheetTitle></SheetHeader>
          <div className="space-y-5 px-4 pb-4">
          <fieldset disabled={!canEdit} className="min-w-0 space-y-4 text-sm">
            <FormRows>
              <FormRow label={t('services.name')} htmlFor="svc-name">
                <Input id="svc-name" maxLength={120} className="w-56 max-w-full" value={draft.name} onChange={(e) => set('name')(e.target.value)} />
              </FormRow>
              <FormRow label={t('services.mode')}>
                <SegmentedControl<ServiceDraft['mode']> aria-label={t('services.mode')} value={draft.mode} onValueChange={set('mode')}
                  options={[{ value: 'offline', label: t('services.modes.offline') }, { value: 'online', label: t('services.modes.online') }]} />
              </FormRow>
              {draft.mode === 'online' && config.googleMeet && (
                <FormRow label={t('services.linkKind')} htmlFor="svc-link-kind" help={draft.linkKind === 'google_meet' ? t('services.linkKindMeetHelp') : undefined}>
                  <OptionSelect id="svc-link-kind" className="w-56 max-w-full" value={draft.linkKind} disabled={!canEdit}
                    onValueChange={(v) => set('linkKind')(v as MeetingLinkKind)}
                    options={[{ value: 'auto', label: t('services.linkKinds.auto') }, { value: 'google_meet', label: t('services.linkKinds.google_meet') }]} />
                </FormRow>
              )}
              {draft.mode === 'online' && (
                <FormRow label={t('services.meetingUrl')} htmlFor="svc-meeting" help={t('services.meetingUrlHelp')}>
                  <Input id="svc-meeting" type="url" placeholder="https://" maxLength={2048} className="w-56 max-w-full" value={draft.meetingUrl} onChange={(e) => set('meetingUrl')(e.target.value)} />
                </FormRow>
              )}
            </FormRows>
            <FormRows>
              <FormRow label={t('services.duration')} htmlFor="svc-duration">
                <Input id="svc-duration" type="number" min={5} max={480} className="w-28 text-right tabular-nums" value={draft.duration} onChange={(e) => set('duration')(e.target.value)} />
              </FormRow>
              <FormRow label={t('services.buffer')} htmlFor="svc-buffer">
                <Input id="svc-buffer" type="number" min={0} max={240} className="w-28 text-right tabular-nums" value={draft.buffer} onChange={(e) => set('buffer')(e.target.value)} />
              </FormRow>
              <FormRow label={t('services.step')} htmlFor="svc-step" help={t('services.stepHelp')}>
                <Input id="svc-step" type="number" min={5} max={480} className="w-28 text-right tabular-nums" value={draft.step} onChange={(e) => set('step')(e.target.value)} />
              </FormRow>
              <FormRow label={t('services.capacity')} htmlFor="svc-capacity">
                <Input id="svc-capacity" type="number" min={1} max={200} className="w-28 text-right tabular-nums" value={draft.capacity} onChange={(e) => set('capacity')(e.target.value)} />
              </FormRow>
              {config.dailyLimit && (
                <FormRow label={t('services.dailyLimit')} htmlFor="svc-daily-limit" help={t('services.dailyLimitHelp')}>
                  <Input id="svc-daily-limit" type="number" min={1} max={500} className="w-28 text-right tabular-nums" value={draft.dailyLimit} onChange={(e) => set('dailyLimit')(e.target.value)} />
                </FormRow>
              )}
            </FormRows>
            <FormRows>
              <FormRow label={t('services.price')} htmlFor="svc-price">
                <Input id="svc-price" inputMode="decimal" placeholder={t('services.free')} className="w-28 text-right tabular-nums" value={draft.price} onChange={(e) => set('price')(e.target.value)} />
              </FormRow>
              <FormRow label={t('services.currency')} htmlFor="svc-currency">
                <Input id="svc-currency" maxLength={3} placeholder="INR" className="w-20 text-center uppercase" value={draft.currency} onChange={(e) => set('currency')(e.target.value.toUpperCase())} />
              </FormRow>
              <FormRow label={t('services.paymentRequired')} help={t('services.paymentRequiredHelp')}>
                <Switch checked={draft.paymentRequired} onCheckedChange={(v) => set('paymentRequired')(!!v)} aria-label={t('services.paymentRequired')} />
              </FormRow>
            </FormRows>
            <div className="space-y-2">
              <Label>{t('services.allowedWeekdays')}</Label>
              <div className="flex flex-wrap gap-3">
                {WEEKDAYS.map((day, i) => (
                  <label key={day} className="flex items-center gap-1.5">
                    <Checkbox checked={draft.weekdays === null || draft.weekdays.includes(i + 1)}
                      onCheckedChange={(v) => toggleDay(i + 1, !!v)} />
                    {tDay(day)}
                  </label>
                ))}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" onClick={() => set('weekdays')(null)}>{t('services.allDays')}</Button>
                <Button type="button" size="sm" variant="outline" onClick={() => { set('weekdays')([1]); set('mode')('offline'); }}>
                  {t('services.mondayPreset')}
                </Button>
              </div>
            </div>
            <FormRows>
              <FormRow label={t('services.feedbackDelay')} htmlFor="svc-feedback">
                <Input id="svc-feedback" type="number" min={0} max={10080} className="w-28 text-right tabular-nums" value={draft.feedbackDelay} onChange={(e) => set('feedbackDelay')(e.target.value)} />
              </FormRow>
              <FormRow label={t('services.rebookAfter')} htmlFor="svc-rebook">
                <Input id="svc-rebook" type="number" min={1} max={365} className="w-28 text-right tabular-nums" value={draft.rebookAfter} onChange={(e) => set('rebookAfter')(e.target.value)} />
              </FormRow>
            </FormRows>
          </fieldset>
          {current && <OfferingsEditor service={current} config={config} canEdit={canEdit} onChanged={onChanged} />}
          {current && canEdit && (
            <IntakeFormPicker serviceId={current.id} value={(current as ServiceDto & { intake_form_id?: string | null }).intake_form_id ?? null}
              intake={intake} onChanged={onChanged} />
          )}
          </div>
          {canEdit && (
            <SheetFooter className="flex-row flex-wrap justify-end border-t border-border/50">
              {current && (
                <Button type="button" variant="ghost" className="me-auto" disabled={busy} onClick={() => { void archive(current, true); setEditing(null); }}>
                  {t('services.archive')}
                </Button>
              )}
              <Button type="button" variant="outline" onClick={() => setEditing(null)}>{t('create.cancel')}</Button>
              <Button type="button" disabled={busy || !draft.name.trim()} onClick={() => void save()}>{t('sheet.save')}</Button>
            </SheetFooter>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}

/** Per location: not offered, a shared calendar, or named practitioners. */
function OfferingsEditor({
  service, config, canEdit, onChanged,
}: { service: ServiceDto; config: AppointmentConfig; canEdit: boolean; onChanged: () => void }) {
  const t = useTranslations('Appointments');
  const failureText = useFailureText();
  const [busy, setBusy] = useState<string | null>(null);
  const locations = config.locations.filter((l) => !l.archived_at);
  const staff = config.staff.filter((s) => !s.archived_at);
  if (locations.length === 0) return null;

  async function put(locationId: string, pooled: boolean, staffIds: string[]) {
    setBusy(locationId);
    const r = await apiRequest('/api/appointments/offerings', {
      method: 'PUT', body: { service_id: service.id, location_id: locationId, pooled, staff_ids: pooled ? [] : staffIds },
    });
    setBusy(null);
    if (!r.ok) return void toast.error(failureText(r));
    onChanged();
  }

  return (
    <div className="space-y-2 border-t border-border pt-4">
      <div className="text-xs font-medium text-muted-foreground">{t('services.offerings')}</div>
      {locations.map((loc) => {
        const rows = config.offerings.filter((o) => o.service_id === service.id && o.location_id === loc.id);
        const pooled = rows.some((o) => o.staff_id === null);
        const staffIds = rows.filter((o) => o.staff_id).map((o) => o.staff_id as string);
        const disabled = !canEdit || busy === loc.id;
        return (
          <div key={loc.id} className="flex flex-wrap items-center gap-3 text-xs">
            <span className="w-32 truncate font-medium">{loc.name}</span>
            <label className="flex items-center gap-1.5">
              <Checkbox checked={pooled} disabled={disabled} onCheckedChange={(v) => void put(loc.id, !!v, [])} />
              {t('services.pooled')}
            </label>
            {!pooled && staff.map((s) => (
              <label key={s.id} className="flex items-center gap-1.5">
                <Checkbox checked={staffIds.includes(s.id)} disabled={disabled}
                  onCheckedChange={(v) => void put(loc.id, false, v ? [...staffIds, s.id] : staffIds.filter((x) => x !== s.id))} />
                {s.display_name}
              </label>
            ))}
          </div>
        );
      })}
      {canEdit && <p className="text-[11px] text-muted-foreground">{t('services.offeringConflict')}</p>}
    </div>
  );
}

interface FormOption { id: string; name: string }

interface IntakeForms { forms: FormOption[]; next: string | null; more: () => void }

/** Published forms for the intake pickers, read once for the whole panel (25 per page). */
function useIntakeForms(enabled: boolean): IntakeForms {
  const [forms, setForms] = useState<FormOption[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const page = useCallback(async (after: string | null) => {
    const r = await apiRequest<{ forms: FormOption[]; next: string | null }>(`/api/appointments/intake-forms${after ? `?after=${after}` : ''}`);
    if (!r.ok) return;
    setForms((prev) => (after ? [...prev, ...r.data.forms] : r.data.forms));
    setNext(r.data.next);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the first page is read once the panel is shown
    if (enabled) void page(null);
  }, [enabled, page]);
  return { forms, next, more: () => { if (next) void page(next); } };
}

/** The intake form a service sends once a booking is confirmed. */
function IntakeFormPicker({ serviceId, value, intake, onChanged }: { serviceId: string; value: string | null; intake: IntakeForms; onChanged: () => void }) {
  const t = useTranslations('Appointments.intake');
  const failureText = useFailureText();
  const { forms, next } = intake;
  const [busy, setBusy] = useState(false);

  async function choose(formId: string) {
    setBusy(true);
    const r = await apiRequest(`/api/appointments/services/${serviceId}`, { method: 'PATCH', body: { intake_form_id: formId || null } });
    setBusy(false);
    if (!r.ok) return void toast.error(failureText(r));
    toast.success(t('saved'));
    onChanged();
  }

  const id = `svc-intake-${serviceId}`;
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{t('label')}</Label>
      <div className="flex flex-wrap items-center gap-2">
        <OptionSelect id={id} className="max-w-xs" value={value ?? ''} disabled={busy} onValueChange={(v) => void choose(v)}
          options={[
            { value: '', label: t('none') },
            ...(value && !forms.some((f) => f.id === value) ? [{ value, label: '…' }] : []),
            ...forms.map((f) => ({ value: f.id, label: f.name })),
          ]} />
        {next && <Button type="button" size="sm" variant="ghost" onClick={intake.more}>{t('loadMore')}</Button>}
      </div>
      <p className="text-[11px] text-muted-foreground">{t('help')}</p>
    </div>
  );
}
