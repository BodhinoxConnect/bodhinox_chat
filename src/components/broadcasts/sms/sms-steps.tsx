'use client';

// v2.3-b: the steps of an SMS campaign that WhatsApp campaigns do not have: the approved DLT template, its values and the way to stop, the time,
// and the check before sending. The audience step is the shared one (../step2-select-audience).
import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowRight, ChevronLeft, CircleAlert, Loader2, RotateCw, Send, Settings } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';

import { SearchField } from '@/components/broadcasts/campaign-ui';
import { fieldNotes, FormField } from '@/components/settings/sms/template-form';
import { callSms, useSmsErrorText } from '@/components/settings/sms/sms-client';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ChoiceList, ChoiceRow } from '@/components/ui/choice-list';
import { DatePicker, TimePicker } from '@/components/ui/date-picker';
import { InfoHint } from '@/components/ui/info-hint';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { UpgradeBadge } from '@/components/ui/upgrade-badge';
import { createClient } from '@/lib/data/client';
import type { SmsAudienceCount } from '@/lib/broadcasts/sms';
import { formatClock, parseClock } from '@/lib/notifications/quiet-hours';
import { smsValueProblem as valueProblem } from '@/lib/sms/render';
import type { SmsTemplateDto } from '@/lib/sms/templates';
import type { SmsTag } from '@/lib/sms/types';
import { timeZoneShortLabel } from '@/lib/time/workspace-time';
import { sampleValue, type SmsSample } from './sms-preview';
import { FIXED_IN_SETTINGS, SMS_SETTINGS_PATH, SmsCampaignError, useSmsCampaignErrorText, type SmsMapping, type SmsMappings } from './sms-client';

export function SettingsLink() {
  const t = useTranslations('Campaigns.sms');
  return <Link href={SMS_SETTINGS_PATH} className={buttonVariants({ variant: 'outline', size: 'sm', className: 'min-h-11 sm:min-h-8' })}><Settings aria-hidden />{t('openSettings')}</Link>;
}

/** What is missing before an SMS can be sent, and where to do it. */
export function SetupNotice({ title, body, link }: { title: string; body: string; link: boolean }) {
  return (
    <div role="status" className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-500/30 bg-amber-500/5 p-4">
      <CircleAlert className="size-5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
      <div className="min-w-0 flex-[1_1_14rem]">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="mt-0.5 text-sm text-muted-foreground">{body}</p>
      </div>
      {link && <SettingsLink />}
    </div>
  );
}

function StepNav({ onBack, busy, children }: { onBack: () => void; busy?: boolean; children: ReactNode }) {
  const t = useTranslations('Campaigns.wizard');
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
      <Button variant="outline" onClick={onBack} disabled={busy} className="text-muted-foreground"><ChevronLeft aria-hidden />{t('back')}</Button>
      {children}
    </div>
  );
}
function NextButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  const t = useTranslations('Campaigns.wizard');
  return <Button onClick={onClick} disabled={disabled}>{t('next')}<ArrowRight aria-hidden /></Button>;
}

/** Templates a campaign can name: live ones that are not for one-time codes. An untested one is shown, but cannot be chosen yet. */
export const campaignTemplates = (templates: SmsTemplateDto[]) => templates.filter((t) => !t.archived_at && !t.is_code);

/** The same templates for a form that names one (a flow step, a store rule); null while they load. */
export function useSmsTemplates(): { templates: SmsTemplateDto[] | 'failed' | null; retry: () => void } {
  const [templates, setTemplates] = useState<SmsTemplateDto[] | 'failed' | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void callSms<{ templates: SmsTemplateDto[] }>('templates').then((answer) => { if (live) setTemplates(answer.ok ? campaignTemplates(answer.data.templates) : 'failed'); });
    return () => { live = false; };
  }, [attempt]);
  return { templates, retry: () => { setTemplates(null); setAttempt((n) => n + 1); } };
}

/** The workspace's own contact fields; null while they load, when they could not be read, and when nobody asks (`wanted`). */
export function useCustomFields(wanted = true): { id: string; field_name: string }[] | null {
  const [fields, setFields] = useState<{ id: string; field_name: string }[] | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    createClient().from('custom_fields').select('id,field_name').order('field_name').then(({ data }) => { if (live) setFields(data as typeof fields); }, () => undefined);
    return () => { live = false; };
  }, [wanted]);
  return fields;
}

export function SmsTemplateStep({ templates, chosen, admin, onChoose, onNext, onBack }: {
  templates: SmsTemplateDto[]; chosen: SmsTemplateDto | null; admin: boolean; onChoose: (template: SmsTemplateDto) => void; onNext: () => void; onBack: () => void;
}) {
  const t = useTranslations('Campaigns.sms');
  const ts = useTranslations('Sms.templates');
  const [search, setSearch] = useState('');
  const term = search.trim().toLowerCase();
  const shown = templates.filter((x) => !term || x.name.toLowerCase().includes(term) || x.body.toLowerCase().includes(term));
  const none = !templates.length, untested = !none && !templates.some((x) => x.tested_at);
  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-base font-semibold text-foreground">{t('templateTitle')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('templateSubtitle')}</p>
      </div>
      {(none || untested) && <SetupNotice title={t(none ? 'noTemplateTitle' : 'untestedTitle')}
        body={t(admin ? (none ? 'noTemplateAdmin' : 'untestedAdmin') : (none ? 'noTemplateAgent' : 'untestedAgent'))} link={admin} />}
      {templates.length > 8 && <SearchField ariaLabel={t('searchTemplates')} placeholder={t('searchTemplates')} value={search} onChange={setSearch} />}
      {shown.length > 0 && (
        <ChoiceList label={t('templateTitle')}>
          {shown.map((x) => (
            <ChoiceRow key={x.id} name="sms-template" value={x.id} checked={chosen?.id === x.id} disabled={!x.tested_at} onChoose={() => onChoose(x)}
              label={<span className="flex flex-wrap items-center gap-x-2 gap-y-1"><span className="min-w-0 break-words">{x.name}</span>
                <Badge variant="secondary">{ts(`categories.${x.category}`)}</Badge>{!x.tested_at && <Badge variant="outline">{ts('notTested')}</Badge>}</span>}
              help={<><span className="block break-words whitespace-pre-wrap">{x.body}</span><span className="mt-1 block">{x.sender_header}{!x.tested_at && ` · ${t('testFirst')}`}</span></>} />
          ))}
        </ChoiceList>
      )}
      {!none && !shown.length && <p className="text-sm text-muted-foreground">{t('noMatches')}</p>}
      {chosen?.category === 'promotional' && <PromoNote />}
      <StepNav onBack={onBack}><NextButton onClick={onNext} disabled={!chosen} /></StepNav>
    </div>
  );
}

function PromoNote() {
  const t = useTranslations('Campaigns.sms');
  return <p className="rounded-xl bg-muted/50 p-3 text-sm text-foreground">{t('promoRule')}</p>;
}

/** The contact field that fits a DLT tag; the others would be refused for every person. */
const CONTACT_FIELD: Partial<Record<SmsTag, 'name' | 'email' | 'phone'>> = { alphanumeric: 'name', email: 'email', cbn: 'phone' };
const sourceOf = (m: SmsMapping) => (m.type === 'static' || m.type === 'stop_link' ? m.type : `${m.type}:${m.value}`);
const mappingOf = (source: string): SmsMapping => {
  if (source === 'stop_link') return { type: 'stop_link' };
  const at = source.indexOf(':');
  return at < 0 ? { type: 'static', value: '' } : { type: source.slice(0, at) as 'field' | 'custom_field' | 'csv_column', value: source.slice(at + 1) };
};
const linkVariable = (template: SmsTemplateDto) => template.variables.find((v) => v.tag === 'url');

/** Empty values to start with. A promotional template made for our stop link gets it at once. */
export function startMappings(template: SmsTemplateDto, host: string): SmsMappings {
  const link = template.category === 'promotional' && template.url_host === host ? linkVariable(template)?.name : undefined;
  return Object.fromEntries(template.variables.map((v) => [v.name, v.name === link ? { type: 'stop_link' as const } : { type: 'static' as const, value: '' }]));
}
export const hasStopLink = (variables: SmsMappings) => Object.values(variables).some((m) => m.type === 'stop_link');

/** Every variable has a source that still exists, and every typed value fits. */
export function valuesReady(template: SmsTemplateDto, variables: SmsMappings, csvColumns: string[]): boolean {
  return template.variables.every((v) => {
    const m = variables[v.name];
    if (!m) return false;
    if (m.type === 'stop_link') return true;
    if (m.type === 'static') return !!m.value.trim() && !valueProblem(template, v, m.value);
    return !!m.value && (m.type !== 'csv_column' || csvColumns.includes(m.value)) && !valueProblem(template, v, m.fallback ?? '', true);
  });
}

export function SmsValuesStep({ template, variables, onChange, csvColumns, sample, optOutInText, onOptOutInText, admin, onNext, onBack }: {
  /** The person in the preview. */
  sample?: SmsSample;
  template: SmsTemplateDto; variables: SmsMappings; onChange: (variables: SmsMappings) => void; csvColumns: string[];
  optOutInText: boolean; onOptOutInText: (on: boolean) => void; admin: boolean; onNext: () => void; onBack: () => void;
}) {
  const t = useTranslations('Campaigns.sms');
  const tp = useTranslations('Broadcasts.wizard.personalize');
  const hints = useTranslations('Sms.test.hints');
  const errorText = useSmsErrorText();
  const fields = useCustomFields() ?? [];
  const set = (name: string, mapping: SmsMapping) => onChange({ ...variables, [name]: mapping });
  const mustStop = template.category === 'promotional' && !hasStopLink(variables);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-base font-semibold text-foreground">{t('valuesTitle')}</h2>
        {template.variables.length > 0 && <p className="mt-1 text-sm text-muted-foreground">{tp('subtitle')}</p>}
      </div>
      {template.variables.map((v, i) => {
        const m = variables[v.name] ?? { type: 'static', value: '' };
        const id = `sms-value-${i}`, field = CONTACT_FIELD[v.tag];
        const problem = m.type === 'static' ? valueProblem(template, v, m.value) : null;
        const fallbackProblem = m.type === 'static' || m.type === 'stop_link' ? null : valueProblem(template, v, m.fallback ?? '', true);
        const columnGone = m.type === 'csv_column' && !csvColumns.includes(m.value);
        // shortcut: only the value of the person in the preview is checked. How many people have one that does not fit belongs in the estimate.
        const sampleProblem = m.type === 'static' || m.type === 'stop_link' || !sample ? null : valueProblem(template, v, sampleValue(m, sample), m.type !== 'csv_column');
        return (
          <fieldset key={v.name} className="space-y-3 rounded-xl border border-border p-4">
            <legend className="sr-only">{v.name}</legend>
            <FormField id={id} label={v.name} error={columnGone ? t('csvColumnGone') : null}>
              <OptionSelect id={id} invalid={columnGone} value={sourceOf(m)} onValueChange={(source) => set(v.name, mappingOf(source))} className="h-11 sm:h-9" options={[
                { value: 'static', label: tp('typeStatic') },
                ...(v.tag === 'url' ? [{ value: 'stop_link', label: t('stopLink') }] : []),
                ...(field ? [{ value: `field:${field}`, label: `${tp('typeContact')}: ${tp(`fieldMap.${field}`)}` }] : []),
                ...csvColumns.map((c) => ({ value: `csv_column:${c}`, label: `${tp('typeCsv')}: ${c}` })),
                ...fields.map((f) => ({ value: `custom_field:${f.id}`, label: `${tp('typeCustom')}: ${f.field_name}` })),
              ]} />
            </FormField>
            {m.type === 'static' && (
              <FormField id={`${id}-text`} label={tp('staticValue')} hint={hints(v.tag, { host: template.url_host ?? '', max: 40 })} error={problem ? errorText(problem) : null}>
                <Input id={`${id}-text`} value={m.value} maxLength={500} autoComplete="off" aria-invalid={!!problem || undefined} aria-describedby={fieldNotes(`${id}-text`)}
                  onChange={(e) => set(v.name, { type: 'static', value: e.target.value })} className="bg-muted" />
              </FormField>
            )}
            {m.type === 'stop_link' && <p className="text-xs text-muted-foreground">{t('stopLinkHint', { host: template.url_host ?? '' })}</p>}
            {sampleProblem && <p role="status" className="text-xs text-amber-700 dark:text-amber-400">{t('sampleProblem', { reason: errorText(sampleProblem) })}</p>}
            {m.type !== 'static' && m.type !== 'stop_link' && (
              <FormField id={`${id}-fallback`} label={tp('fallbackLabel')} hint={t('fallbackHint')} error={fallbackProblem ? errorText(fallbackProblem) : null}>
                <Input id={`${id}-fallback`} value={m.fallback ?? ''} maxLength={500} aria-invalid={!!fallbackProblem || undefined} aria-describedby={fieldNotes(`${id}-fallback`)}
                  onChange={(e) => set(v.name, { ...m, fallback: e.target.value || undefined })} className="bg-muted" />
              </FormField>
            )}
          </fieldset>
        );
      })}
      {mustStop && (
        <div className="space-y-3 rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm">
          <p className="font-medium text-foreground">{t('stopTitle')}</p>
          <p className="text-muted-foreground">{t(linkVariable(template) ? 'stopUseLink' : 'stopNoLink')}</p>
          {admin ? (
            <label className="flex min-h-11 cursor-pointer items-start gap-2 text-foreground">
              <Checkbox className="mt-0.5" checked={optOutInText} onCheckedChange={(on) => onOptOutInText(on === true)} />
              {t('stopInText')}
            </label>
          ) : <p className="text-muted-foreground">{t('stopAskAdmin')}</p>}
        </div>
      )}
      <StepNav onBack={onBack}><NextButton onClick={onNext} disabled={!valuesReady(template, variables, csvColumns) || (mustStop && !(admin && optOutInText))} /></StepNav>
    </div>
  );
}

export interface SmsTime { later: boolean; at: string; window: { start: number; end: number } | null }

export function SmsTimeStep({ time, onChange, scheduled, timeZone, canSchedule, promotional, onNext, onBack }: {
  time: SmsTime; onChange: (time: SmsTime) => void;
  /** The chosen time as an instant; null when none is picked or the clock skips it that day. */
  scheduled: Date | null; timeZone: string | null; canSchedule: boolean; promotional: boolean; onNext: () => void; onBack: () => void;
}) {
  const tw = useTranslations('Broadcasts.wizard.scheduleSend');
  const tc = useTranslations('Campaigns.sendControls');
  const locale = useLocale();
  const { later, at, window } = time;
  const [tooSoon, setTooSoon] = useState(false);
  const sameTimes = window !== null && window.start === window.end;
  const next = () => {
    if (later && (!scheduled || scheduled.getTime() <= Date.now() + 60_000)) { setTooSoon(true); return; }
    onNext();
  };
  return (
    <div className="space-y-6">
      <h2 className="text-base font-semibold text-foreground">{tw('whenLabel')}</h2>
      {promotional && <PromoNote />}
      <div className="space-y-3 rounded-xl border border-border p-4">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl aria-label={tw('whenLabel')} value={later ? 'later' : 'now'} onValueChange={(when) => onChange({ ...time, later: when === 'later' })}
            options={[{ value: 'now', label: tw('whenNow') }, { value: 'later', label: tw('whenLater'), disabled: !canSchedule }]} />
          {!canSchedule && <UpgradeBadge />}
        </div>
        {later && (
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <DatePicker time label={tw('scheduleAt')} value={at} onChange={(v) => { setTooSoon(false); onChange({ ...time, at: v }); }} aria-describedby="sms-zone" className="w-60" />
              <span id="sms-zone" className="text-sm text-muted-foreground">{timeZone ? `${timeZone.replace(/_/g, ' ')} (${timeZoneShortLabel(timeZone, locale)})` : <Loader2 className="size-3.5 animate-spin" />}</span>
            </div>
            <p role={tooSoon ? 'alert' : undefined} className={tooSoon ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>{tw(tooSoon ? 'scheduleTooSoon' : 'scheduleHint')}</p>
          </div>
        )}
      </div>
      <div className="space-y-3 rounded-xl border border-border p-4">
        <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm text-foreground">
          <span className="flex items-center gap-1">{tc('quietHours')}<InfoHint text={tc('quietHoursHint')} /></span>
          <Switch checked={window !== null} onCheckedChange={(on) => onChange({ ...time, window: on ? { start: 10 * 60, end: 21 * 60 } : null })} />
        </label>
        {window && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-foreground">
            <TimePicker label={tc('windowFrom')} value={formatClock(window.start)} onChange={(x) => { const start = parseClock(x); if (start !== null) onChange({ ...time, window: { ...window, start } }); }} className="w-32" />
            <span className="text-muted-foreground">{tc('windowTo')}</span>
            <TimePicker label={tc('windowUntil')} value={formatClock(window.end)} onChange={(x) => { const end = parseClock(x); if (end !== null) onChange({ ...time, window: { ...window, end } }); }} className="w-32" />
            <p className="w-full text-xs text-muted-foreground">{sameTimes ? tc('windowSame') : tc('windowZone', { zone: timeZone ?? '' })}</p>
          </div>
        )}
      </div>
      <StepNav onBack={onBack}><NextButton onClick={next} disabled={sameTimes || (later && !at) || ((later || window !== null) && !timeZone)} /></StepNav>
    </div>
  );
}

const LEFT_OUT = ['no_consent', 'opted_out', 'contact_blocked', 'no_phone', 'missing_value'] as const;
/** The state of the count: null while it runs. */
export type SmsCountState = SmsAudienceCount | SmsCampaignError | null;
/** The campaign can be created from this count. */
export const countAllowsSend = (count: SmsCountState): count is SmsAudienceCount =>
  !!count && !(count instanceof SmsCampaignError) && count.sendable > 0 && !count.over_limit && count.daily_limit !== null;

/** Refusals whose sentence speaks of creating the campaign, or of an unclear outcome: a count has neither. */
const COUNT_FAILED = ['generic', 'no_answer', 'campaign_input', 'campaign_conflict'];

/** Who gets it, who is left out and why, and what stands in the way. */
export function SmsCount({ count, parts, promotional, csv, settings, onRetry }: {
  count: SmsCountState; parts: number; promotional: boolean; csv: boolean;
  /** The member may change the SMS settings. */
  settings: boolean; onRetry: () => void;
}) {
  const t = useTranslations('Campaigns.sms');
  const tw = useTranslations('Campaigns.wizard');
  const tUi = useTranslations('UiPrimitives');
  const errorText = useSmsCampaignErrorText();
  const locale = useLocale();
  const n = (value: number) => value.toLocaleString(locale);
  if (!count) return <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden />{tw('counting')}</p>;
  if (count instanceof SmsCampaignError) return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
      <span className="min-w-0 flex-[1_1_14rem]">{COUNT_FAILED.includes(count.code) ? t('countFailed') : errorText(count)}</span>
      {settings && FIXED_IN_SETTINGS.includes(count.code) && <SettingsLink />}
      <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8" onClick={onRetry}><RotateCw aria-hidden />{tUi('retry')}</Button>
    </div>
  );
  const limit = count.campaign_daily_limit;
  return (
    <div className="space-y-3 text-sm">
      <p className="flex flex-wrap items-baseline gap-x-2">
        <strong className="text-2xl font-bold tabular-nums text-foreground">{n(count.sendable)}</strong>
        <span className="text-muted-foreground">{t('willGetIt', { count: count.sendable, total: count.total })}</span>
      </p>
      {count.total > count.sendable && (
        <div>
          <p className="text-xs font-medium text-foreground">{t('leftOutTitle', { count: count.total - count.sendable })}</p>
          <ul className="mt-1 list-disc space-y-0.5 ps-5 text-xs text-muted-foreground">
            {LEFT_OUT.filter((reason) => count.left_out[reason] > 0).map((reason) => <li key={reason}>{t(`leftOut.${reason}`, { count: count.left_out[reason] })}</li>)}
          </ul>
        </div>
      )}
      {csv && promotional && <p className="text-xs text-muted-foreground">{t('csvNoOptIn')}</p>}
      {count.sendable > 0 && parts > 0 && <p className="text-xs text-muted-foreground">{t('billed', { count: parts, total: n(count.sendable * parts) })}</p>}
      {count.sendable === 0 && <p role="alert" className="text-destructive">{errorText(new SmsCampaignError('sms_nobody'))}</p>}
      {count.over_limit && <p role="alert" className="text-destructive">{t('overLimit')}</p>}
      {count.daily_limit === null ? <SetupNotice title={t('notConnectedTitle')} body={t(settings ? 'notConnectedAdmin' : 'notConnectedAgent')} link={settings} />
        : limit !== null && count.sendable > limit && !count.over_limit && <p className="text-amber-700 dark:text-amber-400">{t('dailyLimit', { limit: n(limit), days: Math.ceil(count.sendable / limit) })}</p>}
    </div>
  );
}

export function SmsReviewStep({ name, onNameChange, template, audienceLabel, when, window, later = false, count, countView, sending, unclear = false, error, settings, onSend, onBack }: {
  name: string; onNameChange: (name: string) => void; template: SmsTemplateDto; audienceLabel: string; when: string; window: string | null; later?: boolean;
  count: SmsCountState; countView: ReactNode; sending: boolean;
  /** Nobody knows whether the campaign was created: only the same send again, or the list. */
  unclear?: boolean; error: unknown; settings: boolean; onSend: () => void; onBack: () => void;
}) {
  const t = useTranslations('Campaigns.sms');
  const tw = useTranslations('Campaigns.wizard');
  const tb = useTranslations('Broadcasts.wizard.scheduleSend');
  const ts = useTranslations('Sms.templates');
  const errorText = useSmsCampaignErrorText();
  const known = error instanceof SmsCampaignError && error.code !== 'no_answer';
  const rows: [string, ReactNode][] = [
    [tw('reviewChannel'), t('channel')],
    [tb('template'), `${template.name} · ${ts(`categories.${template.category}`)}`],
    [t('sender'), template.sender_header],
    [tw('reviewAudience'), audienceLabel],
    [tw('reviewWhen'), <span key="when">{when}{window && <span className="block text-xs text-muted-foreground">{window}</span>}</span>],
  ];
  return (
    <div className="space-y-6">
      <h2 className="text-base font-semibold text-foreground">{tw('reviewTitle')}</h2>
      <dl className="grid grid-cols-[minmax(0,6rem)_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm sm:grid-cols-[minmax(0,7rem)_minmax(0,1fr)]">
        <dt className="self-center text-muted-foreground"><label htmlFor="sms-campaign-name">{tw('reviewName')}</label></dt>
        <dd><Input id="sms-campaign-name" value={name} maxLength={200} disabled={unclear} placeholder={tw('namePlaceholder')} aria-invalid={!name.trim()} onChange={(e) => onNameChange(e.target.value)} className="bg-muted" /></dd>
        {rows.map(([label, value]) => <div key={label} className="contents"><dt className="text-muted-foreground">{label}</dt><dd className="break-words text-foreground">{value}</dd></div>)}
      </dl>
      <div aria-live="polite" className="rounded-xl border border-border bg-card p-4">{countView}</div>
      {template.category === 'promotional' && <PromoNote />}
      {!!error && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
          <span className="min-w-0 flex-[1_1_14rem]">{unclear && known && <span className="mb-1 block">{errorText(error)}</span>}{unclear ? t('errors.no_answer') : errorText(error)}</span>
          {settings && error instanceof SmsCampaignError && FIXED_IN_SETTINGS.includes(error.code) && <SettingsLink />}
        </div>
      )}
      {unclear ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
          <Link href="/broadcasts" className={buttonVariants({ variant: 'outline' })}>{t('openList')}</Link>
          <Button onClick={onSend} disabled={sending}>{sending ? <Loader2 className="animate-spin" aria-hidden /> : <RotateCw aria-hidden />}{t('tryAgain')}</Button>
        </div>
      ) : (
        <StepNav onBack={onBack} busy={sending}>
          <Button onClick={onSend} disabled={sending || !name.trim() || !countAllowsSend(count)}>
            {sending ? <Loader2 className="animate-spin" aria-hidden /> : <Send aria-hidden />}{later ? tb('scheduleBroadcast') : t('send')}
          </Button>
        </StepNav>
      )}
    </div>
  );
}
