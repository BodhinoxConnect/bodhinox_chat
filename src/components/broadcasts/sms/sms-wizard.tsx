'use client';

// v2.3-b: Campaigns > New campaign > SMS. Template, audience, values, time, check and send. The values come after the audience, because a value
// can be a column of the CSV. ?from=<id> starts from an earlier SMS campaign (Duplicate). There are no drafts: the server keeps none for SMS.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Check, Loader2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { FeatureLocked } from '@/components/billing/feature-locked';
import { callSms, useSmsRights } from '@/components/settings/sms/sms-client';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { InlineError } from '@/components/ui/inline-error';
import { PageHeader } from '@/components/ui/page-header';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { useFeature } from '@/hooks/use-feature';
import { planAllows, usePlan } from '@/lib/billing/client';
import type { AudienceConfig } from '@/lib/broadcast-audience';
import { csvValueColumns } from '@/lib/broadcast-csv';
import { fetchCampaignListTools, fetchWorkspaceTimeZone, type CampaignListTools } from '@/lib/broadcasts/campaign-client';
import { scheduleLocalToUtc } from '@/lib/broadcasts/schedule-time';
import { createClient } from '@/lib/data/client';
import { formatClock } from '@/lib/notifications/quiet-hours';
import type { SmsConnectionDto } from '@/lib/sms/connection';
import { smsParts } from '@/lib/sms/parts';
import type { SmsTemplateDto } from '@/lib/sms/templates';
import { Step2SelectAudience } from '../step2-select-audience';
import { useSampleContact } from '../use-sample-contact';
import { defaultCampaignName, prefillFromBroadcast } from '../wizard-prefill';
import { estimateSms, latestOnly, sendSmsCampaign, SmsCampaignError, type SmsMappings } from './sms-client';
import { sampleSmsText, SmsPreview, type SmsSample } from './sms-preview';
import { campaignTemplates, countAllowsSend, hasStopLink, SetupNotice, SmsCount, SmsReviewStep, SmsTemplateStep, SmsTimeStep, SmsValuesStep, startMappings,
  type SmsCountState, type SmsTime } from './sms-steps';

const STEPS = ['template', 'audience', 'values', 'time', 'review'] as const;
type Step = (typeof STEPS)[number];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The audience step counts after a pause in the clicks: the server takes 30 counts a minute. */
const COUNT_DELAY_MS = 400;

/** The steps of this template: nothing to fill in and nothing to confirm leaves the values out. */
export const smsSteps = (template: Pick<SmsTemplateDto, 'variables' | 'category'> | null): Step[] =>
  STEPS.filter((step) => step !== 'values' || !template || template.variables.length > 0 || template.category === 'promotional');

/** The values of a copied campaign that still fit: a mapping per variable the template has now, the stop link included. */
export function copiedMappings(template: SmsTemplateDto, host: string, row: Parameters<typeof prefillFromBroadcast>[0]): SmsMappings {
  const kept = prefillFromBroadcast(row).variables;
  const before = row.template_variables ?? {};
  // A variable may be called "constructor".
  return Object.fromEntries(Object.entries(startMappings(template, host)).map(([name, start]) => {
    const stored = Object.hasOwn(before, name) ? before[name] as { type?: unknown } | null : null;
    return [name, stored?.type === 'stop_link' ? { type: 'stop_link' as const } : Object.hasOwn(kept, name) ? kept[name] : start];
  }));
}

/** The audience of a copied campaign. A CSV is not stored: the copy waits for a new file, and never goes to all contacts instead. */
export function copiedAudience(row: Parameters<typeof prefillFromBroadcast>[0]): AudienceConfig {
  const { audience } = prefillFromBroadcast(row), days = row.audience_filter?.skipRecentDays;
  return { ...audience, ...(row.audience_filter?.type === 'csv' ? { type: 'csv' } : {}), ...(typeof days === 'number' && days > 0 ? { skipRecentDays: days } : {}) };
}

/** After the template was changed: the values of the variables it still has. */
export const keptMappings = (before: SmsTemplateDto, after: SmsTemplateDto, host: string, variables: SmsMappings): SmsMappings =>
  Object.fromEntries(Object.entries(startMappings(after, host)).map(([name, start]) => {
    const tag = (template: SmsTemplateDto) => template.variables.find((v) => v.name === name)?.tag;
    return [name, (tag(before) === tag(after) && variables[name]) || start];
  }));

/** What the confirm window says about the start. */
export const confirmKey = (later: boolean, promotional: boolean, window: boolean) =>
  later ? (promotional ? 'confirmLaterPromo' : 'confirmLater') : window ? 'confirmWindow' : promotional ? 'confirmPromo' : 'confirmNow';

export function SmsWizard() {
  const t = useTranslations('Campaigns.sms');
  const tc = useTranslations('Campaigns');
  const tb = useTranslations('Broadcasts.wizard.scheduleSend');
  const locale = useLocale();
  const router = useRouter();
  const confirm = useConfirm();
  const { profileLoading, access } = useAuth();
  const customRole = !!access;
  const mayCampaign = useFeature('campaigns.send');
  const canSend = useCan('send-messages') && mayCampaign;
  const { channels: canConnect, readTemplates } = useSmsRights();
  // Only an owner or admin may confirm that the approved text itself says how to stop.
  const admin = useCan('edit-settings');
  const plan = usePlan();
  const fromParam = useSearchParams().get('from');
  const fromId = fromParam && UUID.test(fromParam) ? fromParam : null;

  const [templates, setTemplates] = useState<SmsTemplateDto[] | 'failed' | 'off' | null>(null);
  const [connected, setConnected] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [stepKey, setStepKey] = useState<Step>('template');
  const [template, setTemplate] = useState<SmsTemplateDto | null>(null);
  const [audience, setAudience] = useState<AudienceConfig>({ type: 'all' });
  const [variables, setVariables] = useState<SmsMappings>({});
  const [optOutInText, setOptOutInText] = useState(false);
  const [time, setTime] = useState<SmsTime>({ later: false, at: '', window: null });
  const [timeZone, setTimeZone] = useState<string | null>(null);
  const [ownName, setOwnName] = useState<string | null>(null);
  const [count, setCount] = useState<SmsCountState>(null);
  const [recount, setRecount] = useState(0);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  /** A send had no clear answer, so the campaign may exist: nothing can be changed any more, only sent again as it is. */
  const [unclear, setUnclear] = useState(false);
  const [listTools, setListTools] = useState<CampaignListTools | null>(null);
  // One id for this wizard: a second try returns the campaign already created.
  const [clientRequestId] = useState(() => crypto.randomUUID());
  const sample = useSampleContact();

  const mayUse = canSend && readTemplates;
  // The number check of WhatsApp campaigns, while it is switched on. An SMS goes to Indian numbers only, so ten digits get 91.
  useEffect(() => { if (mayUse) void fetchCampaignListTools().then((tools) => setListTools(tools && { ...tools, defaultCountryCode: '91' })); }, [mayUse]);
  /** The campaign that was copied. Once only: a later reading of the templates must not put back what the member has changed since. */
  const copied = useRef<string | null>(null);
  useEffect(() => {
    if (!mayUse) return;
    let live = true;
    void (async () => {
      const [list, connection] = await Promise.all([
        callSms<{ templates: SmsTemplateDto[] }>('templates'), canConnect ? callSms<{ connection: SmsConnectionDto | null }>('connection') : null,
      ]);
      if (!live) return;
      if (connection?.ok) setConnected(connection.data.connection?.status === 'active');
      // A failed second reading (the rights changed) leaves the member where they are.
      if (!list.ok) { setTemplates((now) => now ?? (list.status === 404 ? 'off' : 'failed')); return; }
      const usable = campaignTemplates(list.data.templates);
      if (fromId && copied.current !== fromId) {
        const { data: row, error: failed } = await createClient().from('broadcasts').select('*').eq('id', fromId).maybeSingle();
        if (!live) return;
        copied.current = fromId;
        if (failed || row?.channel !== 'sms') toast.error(tc('wizard.loadFailed'));
        else {
          setOwnName(tc('wizard.copyName', { name: row.name }).slice(0, 200));
          setAudience(copiedAudience(row));
          const found = usable.find((x) => x.id === row.sms_template_id && x.tested_at);
          if (found) { setTemplate(found); setVariables(copiedMappings(found, window.location.hostname, row)); } else toast.error(t('templateGone'));
        }
      }
      // Last: until here the spinner shows, so nothing can be chosen that the copy would replace.
      setTemplates(usable);
    })().catch(() => { if (live) setTemplates((now) => now ?? 'failed'); });
    return () => { live = false; };
  }, [mayUse, canConnect, fromId, attempt, t, tc]);

  const steps = smsSteps(template);
  const step = template && steps.includes(stepKey) ? stepKey : 'template';
  const index = steps.indexOf(step);
  const go = (to: number) => { setError(null); setCount(null); setStepKey(steps[to]); };
  useEffect(() => { document.querySelector('.studio-main')?.scrollTo({ top: 0 }); }, [step]);

  // The app shows India time when the zone could not be read, so a send time asks for it again.
  const needsZone = time.later || time.window !== null;
  useEffect(() => {
    if (!needsZone || timeZone) return;
    let live = true;
    fetchWorkspaceTimeZone(customRole).then((zone) => { if (live) setTimeZone(zone); }, () => {
      if (!live) return;
      setTime((now) => ({ ...now, later: false, window: null }));
      toast.error(t('zoneFailed'));
    });
    return () => { live = false; };
  }, [needsZone, timeZone, customRole, t]);

  const templateId = template?.id;
  const [newest] = useState(() => latestOnly(COUNT_DELAY_MS));
  const reach = useCallback((of: AudienceConfig) => newest(async () => (await estimateSms(templateId!, of)).sendable), [newest, templateId]);

  // The last step counts again, now with the values: a person without one is left out.
  const reviewing = step === 'review';
  useEffect(() => {
    if (!reviewing || !template) return;
    let live = true;
    estimateSms(template.id, audience, variables, template).then((n) => { if (live) setCount(n); },
      (failed) => { if (live) setCount(failed instanceof SmsCampaignError ? failed : new SmsCampaignError('generic')); });
    return () => { live = false; };
  }, [reviewing, template, audience, variables, recount]);

  if (profileLoading) return <div className="flex justify-center py-20"><Loader2 className="size-6 animate-spin text-muted-foreground" aria-label={tc('message.loading')} /></div>;
  const header = <PageHeader className="mb-6" title={t('title')} subtitle={t('subtitle')} />;
  const alone = (body: React.ReactNode) => <div data-support-area="campaigns.new-broadcast" className="mx-auto max-w-6xl">{header}{body}</div>;
  if (!canSend) return alone(<SetupNotice title={t('noAccessTitle')} body={t('errors.forbidden')} link={false} />);
  if (!readTemplates) return alone(<SetupNotice title={t('noTemplatesAccessTitle')} body={t('noTemplatesAccess')} link={false} />);
  if (!planAllows(plan, 'sms')) return alone(<FeatureLocked feature="sms" />);
  if (templates === 'off') return alone(<SetupNotice title={t('title')} body={t('errors.sms_off')} link={false} />);
  if (templates === 'failed') return alone(<InlineError message={t('loadFailed')} onRetry={() => { setTemplates(null); setAttempt((n) => n + 1); }} />);

  const csvColumns = audience.type === 'csv' ? csvValueColumns(audience.csvContacts ?? []) : [];
  const person: SmsSample = { contact: sample.contact, customValues: sample.customValues, csv: audience.csvContacts?.[0]?.values, origin: typeof window === 'undefined' ? '' : window.location.origin };
  const text = template ? sampleSmsText(template, variables, person) : null;
  const promotional = template?.category === 'promotional';
  const scheduled = time.later && timeZone ? scheduleLocalToUtc(time.at, timeZone) : null;
  const name = ownName ?? (template ? defaultCampaignName(template.name, new Date(), locale, timeZone ?? undefined) : '');
  const when = scheduled && timeZone ? scheduled.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }) : tc('wizard.reviewNow');
  const windowText = time.window && timeZone ? tc('sendControls.confirmWindow', { from: formatClock(time.window.start), until: formatClock(time.window.end), zone: timeZone }) : null;

  /** The template is another one by now: the member reads the new text and goes through the steps again. */
  async function readTemplateAgain(before: SmsTemplateDto) {
    const list = await callSms<{ templates: SmsTemplateDto[] }>('templates');
    const usable = list.ok ? campaignTemplates(list.data.templates) : null;
    const found = usable?.find((x) => x.id === before.id && x.tested_at) ?? null;
    setTemplates(usable ?? 'failed');
    setTemplate(found);
    setVariables(found ? keptMappings(before, found, window.location.hostname, variables) : {});
    setOptOutInText(false);
    go(0);
    toast.error(t('errors.template_changed'));
  }

  async function send() {
    if (!template || sending) return;
    if (!unclear) {
      if (!countAllowsSend(count)) return;
      const body = [t(confirmKey(!!scheduled, promotional, !!windowText), { when }), windowText].filter(Boolean).join(' ');
      if (!(await confirm({ title: t('confirmTitle', { count: count.sendable }), body, confirmLabel: scheduled ? tb('scheduleBroadcast') : t('send'), focusCancel: true }))) return;
    }
    setSending(true);
    setError(null);
    const result = await sendSmsCampaign({
      name: name.trim(), template, audience, variables, clientRequestId, sendWindow: time.window,
      ...(promotional && !hasStopLink(variables) && admin && optOutInText ? { optOutInText: true } : {}),
      ...(scheduled ? { scheduledAt: scheduled.toISOString() } : {}),
    }, unclear);
    if (result.kind === 'created') {
      if (result.again) toast.info(t('alreadyCreated'));
      router.push(`/broadcasts/${result.id}`);
      return;
    }
    if (result.kind === 'refused' && result.error.code === 'template_changed') await readTemplateAgain(template);
    else setError(result.error);
    setUnclear(result.kind === 'unclear');
    setSending(false);
  }
  const nav = { onNext: () => go(index + 1), onBack: () => (index ? go(index - 1) : router.push('/broadcasts')) };

  return (
    <div data-support-area="campaigns.new-broadcast" className="mx-auto max-w-6xl">
      {header}
      {!connected && <div className="mb-6"><SetupNotice title={t('notConnectedTitle')} body={t('notConnectedAdmin')} link /></div>}
      <ol data-support-area="campaigns.new-broadcast.steps" className="mb-6 flex gap-1 overflow-x-auto [scrollbar-width:none]">
        {steps.map((key, i) => (
          <li key={key} aria-current={i === index ? 'step' : undefined}
            className={`flex min-w-0 border-b-2 text-[13px] font-medium whitespace-nowrap ${i === index ? 'flex-1 border-primary text-foreground' : `flex-none text-muted-foreground sm:flex-1 ${i < index ? 'border-primary' : 'border-border'}`}`}>
            <button type="button" disabled={i >= index || sending || unclear} onClick={() => go(i)}
              className="flex min-h-11 min-w-0 items-center gap-2 rounded-sm px-1 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset enabled:hover:text-foreground disabled:cursor-default">
              <span className={`inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${i === index ? 'bg-primary text-primary-foreground' : i < index ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground'}`}>
                {i < index ? <Check className="size-3" aria-hidden /> : i + 1}
              </span>
              <span className={i === index ? 'truncate' : 'truncate max-sm:sr-only'}>{t(`steps.${key}`)}</span>
            </button>
          </li>
        ))}
      </ol>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div data-support-area="campaigns.new-broadcast.step" className="min-h-[400px] min-w-0 rounded-2xl bg-card p-4 shadow-[var(--depth)] sm:p-6">
          {!templates ? <div className="flex justify-center py-20"><Loader2 className="size-6 animate-spin text-muted-foreground" aria-label={tc('message.loading')} /></div>
            : step === 'template' ? (
              <SmsTemplateStep templates={templates} chosen={template} admin={canConnect} {...nav} onChoose={(picked) => {
                if (picked.id === template?.id) return;
                // Values belong to one template, and so does the word that its text says how to stop.
                setTemplate(picked);
                setVariables(startMappings(picked, window.location.hostname));
                setOptOutInText(false);
              }} />
            ) : step === 'audience' ? (
              <div className="space-y-4">
                {promotional && <p className="rounded-xl bg-muted/50 p-3 text-sm text-foreground">{t('audiencePromo')}</p>}
                <Step2SelectAudience channel="sms" listTools={listTools} reach={reach} audience={audience} onUpdate={setAudience} {...nav} />
              </div>
            ) : template && step === 'values' ? (
              <SmsValuesStep template={template} variables={variables} onChange={setVariables} csvColumns={csvColumns} sample={person}
                optOutInText={optOutInText} onOptOutInText={setOptOutInText} admin={admin} {...nav} />
            ) : step === 'time' ? (
              <SmsTimeStep time={time} onChange={setTime} scheduled={scheduled} timeZone={timeZone} canSchedule={planAllows(plan, 'campaign_scheduling')} promotional={promotional} {...nav} />
            ) : template && (
              <SmsReviewStep name={name} onNameChange={setOwnName} template={template} audienceLabel={tc(`wizard.audience.${audience.type === 'custom_field' ? 'customField' : audience.type}`)}
                when={when} later={!!scheduled} window={windowText} count={count} sending={sending} unclear={unclear} error={error} settings={canConnect} onSend={() => void send()} onBack={nav.onBack}
                countView={<SmsCount count={count} parts={text ? smsParts(text).parts : 0} promotional={promotional} csv={audience.type === 'csv'} settings={canConnect} onRetry={() => {
                  if (count instanceof SmsCampaignError && count.code === 'template_changed') { void readTemplateAgain(template); return; }
                  setCount(null);
                  setRecount((n) => n + 1);
                }} />} />
            )}
        </div>
        <aside data-support-area="campaigns.new-broadcast.preview" aria-label={tc('wizard.preview')} className="self-start lg:sticky lg:top-4">
          <SmsPreview text={text} sender={template?.sender_header} emptyLabel={t('previewEmpty')} />
        </aside>
      </div>
    </div>
  );
}
