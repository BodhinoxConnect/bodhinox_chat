'use client';

import { useEffect, useState, type ReactNode } from 'react';
import type { AudienceConfig } from '@/lib/broadcast-audience';
// send-window.ts reaches the database (server only); the same clock helpers live in this client-safe module.
import { formatClock, parseClock } from '@/lib/notifications/quiet-hours';
import { MessageTemplate } from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { ChevronLeft, CalendarClock, Clock, FlaskConical, Send, Loader2, Users, Save, RotateCw } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { timeZoneShortLabel } from '@/lib/time/workspace-time';
import { templateTtlUiEnabled } from '@/lib/whatsapp/template-ttl';
import { formatTtl } from '@/components/templates/template-ttl-note';
import { isProductTemplateKind } from '@/lib/whatsapp/product-templates';
import type { CampaignSendExtras } from '@/lib/whatsapp/template-send-params';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import { NUMBER_NOT_ALLOWED } from '@/lib/auth/errors';
import type { AbHoldoutChoice, VariableMapping } from '@/lib/broadcast-create';
import { useAudienceLimitsText } from '@/components/broadcasts/audience-limits-fields';
import { AbHoldoutFields } from '@/components/broadcasts/ab-holdout-fields';
import { CampaignRepliesField, repliesBody, type RepliesChoice } from '@/components/broadcasts/campaign-replies-field';
import { loadAssignOptions, type AssignOption } from '@/lib/chat-links/assign-options';
import { SEND_TIME_PROBLEM_ID, SendTimeField, sendTimeProblem } from '@/components/broadcasts/send-time-field';
import { CampaignNumbersField, chosenNumbers, NUMBERS_PROBLEM_ID, sharedNumbers } from '@/components/broadcasts/campaign-numbers-field';
import type { NumberChoice } from '@/lib/broadcasts/several-numbers-flag';
import type { NumberShare } from '@/lib/broadcasts/number-choice';
import { sendTimeValid, type SendTime, type SendTimePreview } from '@/lib/broadcasts/local-time-flag';
import { holdoutSplit } from '@/components/broadcasts/ab-test-ui';

import { planAllows, usePlan } from '@/lib/billing/client';
import { UpgradeBadge } from '@/components/ui/upgrade-badge';
import { InfoHint } from '@/components/ui/info-hint';
import { campaignSendFrom, NumberSelect } from '@/components/settings/numbers/number-select';
import { CampaignCostEstimate, formatMinor } from '@/components/broadcasts/campaign-cost';
import { RupeeInput, rupeesToMinor } from '@/components/broadcasts/cost-cap-dialog';
import { COST_CAP_CURRENCY, costRateCategory, type WorkspaceCost } from '@/lib/broadcasts/cost-cap-flag';
import { numberLabel, useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { dailyLimitPlan } from '@/components/broadcasts/daily-limit-ui';
import { DAILY_LIMIT_REFUSED_ID, DailyLimitNote } from '@/components/broadcasts/daily-limit-note';
import { campaignReach, fetchWorkspaceTimeZone } from '@/lib/broadcasts/campaign-client';
import { END_OF_DAY, scheduleLocalToUtc } from '@/lib/broadcasts/schedule-time';
import { AB_MIN_RECIPIENTS } from '@/lib/broadcasts/ab-test-flag';
import { campaignFailureTagPublicEnabled } from '@/lib/broadcasts/failure-tag-flag';
import { createClient } from '@/lib/data/client';
import { Checkbox } from '@/components/ui/checkbox';
import { OptionSelect } from '@/components/ui/option-select';
import { useAuth } from '@/hooks/use-auth';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { useSendGuard } from '@/hooks/use-send-guard';
import { DatePicker, TimePicker } from '@/components/ui/date-picker';

const TEST_NUMBERS_KEY = 'bodhinox.campaignTestNumbers';

type FailedTagChoice = { tagId: string; onlyNotOnWhatsapp?: boolean };

interface Step4Props {
  name: string;
  onNameChange: (name: string) => void;
  template: MessageTemplate;
  audience: AudienceConfig;
  /**
   * `scheduledAt` (ISO) sends later instead of now. `whatsappConfigId` is the
   * number chosen under "Send from" (null = the workspace default; the picker
   * only shows when the workspace has two or more numbers).
   */
  onSend: (scheduledAt?: string, options?: { whatsappConfigId: string | null; numbers?: NumberChoice }) => void;
  /** Variable mappings and header media, so a test send matches the real campaign. */
  variables: Record<string, VariableMapping>;
  headerMediaUrl?: string;
  /** Location, offer end and coupon code chosen in step 3. */
  sendExtras?: CampaignSendExtras;
  /** Version B of an A/B test (v1.4-l): half of the people get it instead. */
  versionB?: { template: MessageTemplate; variables: Record<string, VariableMapping>; headerMediaUrl?: string; sendExtras?: CampaignSendExtras };
  /** Hold back a share for the better version (v1.4-m); null = off. Only with versionB. */
  holdout?: AbHoldoutChoice | null;
  onHoldoutChange?: (holdout: AbHoldoutChoice | null) => void;
  /** Both versions track link clicks, so clicks can pick the winner. */
  clicksTracked?: boolean;
  onSaveDraft?: () => void;
  /** Lifted to the wizard so a saved draft keeps them: send later, its time (datetime-local), the number. */
  later: boolean;
  onLaterChange: (later: boolean) => void;
  scheduleAt: string;
  onScheduleAtChange: (value: string) => void;
  fromNumberId: string | null;
  onFromNumberChange: (id: string | null) => void;
  /** Quiet hours (minutes after midnight, workspace time zone); null = any time. */
  sendWindow: { start: number; end: number } | null;
  onSendWindowChange: (window: { start: number; end: number } | null) => void;
  /** A time where each person is, instead of quiet hours (backlog 92); absent while the server has it switched off. */
  sendTime?: { value: SendTime | null; onChange: (value: SendTime | null) => void };
  /** Several numbers (backlog 74); absent while the server has it switched off. */
  several?: { value: NumberChoice | null; onChange: (value: NumberChoice | null) => void };
  /** The tag for contacts whose message fails (v1.3-p); null = off, tagId '' = on with no tag chosen yet. */
  failedTag?: FailedTagChoice | null;
  onFailedTagChange?: (choice: FailedTagChoice | null) => void;
  /** Who gets the replies (backlog 71); absent while the server has it switched off. */
  replies?: { value: RepliesChoice | null; onChange: (value: RepliesChoice | null) => void; quiet: boolean; onQuietChange: (quiet: boolean) => void };
  /** The workspace's campaign cost figures (ie-e); absent while cost caps are off, and then no cap is offered. */
  costCapInfo?: WorkspaceCost | null;
  /** The campaign's cost cap in paise; null = off, 0 = on with no valid amount yet. */
  costCap?: { capMinor: number } | null;
  onCostCapChange?: (cap: { capMinor: number } | null) => void;
  /** The backup SMS or email (v2.3-d, v2.3-e); absent while it is off. `max`: the most people it may reach, null without a rule. `check`: false keeps the confirmation closed. */
  backup?: { form: ReactNode; max: number | null; by?: 'sms' | 'email' | 'both'; check: () => boolean };
  onBack: () => void;
  isProcessing: boolean;
}

export function Step4ScheduleSend({
  name,
  onNameChange,
  template,
  audience,
  onSend,
  variables,
  headerMediaUrl,
  sendExtras,
  versionB,
  holdout = null,
  onHoldoutChange,
  clicksTracked = false,
  onSaveDraft,
  later: chosenLater,
  onLaterChange: setLater,
  scheduleAt,
  onScheduleAtChange: setScheduleAt,
  fromNumberId: chosenNumberId,
  onFromNumberChange: setFromNumberId,
  sendWindow,
  onSendWindowChange,
  sendTime,
  several,
  failedTag = null,
  onFailedTagChange,
  replies,
  costCapInfo = null,
  costCap = null,
  onCostCapChange,
  backup,
  onBack,
  isProcessing,
}: Step4Props) {
  const t = useTranslations('Broadcasts.wizard');
  const tUi = useTranslations('UiPrimitives');
  const tc = useTranslations('Campaigns.sendControls');
  const tr = useTranslations('Campaigns.replies');
  const tst = useTranslations('Campaigns.sendTime');
  // ie-a: the workspace's own quiet hours, which hold marketing templates whatever is chosen here.
  const guard = useSendGuard()?.settings;
  const tl = useTranslations('Campaigns.dailyLimit');
  const tAb = useTranslations('Campaigns.abTest');
  const tBackup = useTranslations('Sms.backup');
  const tn = useTranslations('whatsappNumbers');
  const tnum = useTranslations('Campaigns.numbers');
  const te = useTranslations('Campaigns.actions.errors');
  const tt = useTranslations('Settings.templates');
  const { numbers: allNumbers } = useWhatsAppNumbers();
  // A template is approved per WhatsApp Business Account, so only numbers in
  // the template's WABA (or with no WABA on file) can send it.
  const templateWaba = (template as { waba_id?: string | null }).waba_id ?? null;
  const { numbers, from: fromNumberId, noDefault } = campaignSendFrom(allNumbers, allNumbers.filter((n) => !templateWaba || !n.waba_id || n.waba_id === templateWaba), chosenNumberId);
  const defaultNumber = allNumbers.find((n) => n.is_default);
  // Shown in the summary and confirmation only when there is a choice to see.
  const sendingNumber = fromNumberId ? allNumbers.find((n) => n.id === fromNumberId) : defaultNumber;
  // Backlog 74: the numbers that can share this campaign with the main one, and what the campaign gets.
  const shared = several ? sharedNumbers(numbers, sendingNumber) : [];
  const showSeveral = !!several && (shared.length > 1 || !!several.value);
  const chosen = several ? chosenNumbers(several.value, shared) : null;
  const numbersMissing = !!several?.value && !chosen;
  const sendFromLabel = chosen ? chosen.mode === 'own' ? tnum('mode.own') : chosen.ids.flatMap((id) => shared.filter((n) => n.id === id).map((n) => numberLabel(n, tn))).join(', ')
    : allNumbers.length > 1 && sendingNumber ? numberLabel(sendingNumber, tn) : null;
  const [showConfirm, setShowConfirm] = useState(false);
  // The cost cap (ie-e). Without a price for this template's category nothing could be counted, so none is offered.
  const capAvailable = !!costCapInfo?.rate_available[costRateCategory(template.category)];
  const [capText, setCapText] = useState(costCap?.capMinor ? String(Math.floor(costCap.capMinor / 100)) : '');
  const capInvalid = costCap !== null && capAvailable && costCap.capMinor === 0;
  // The tag for contacts whose message fails (v1.3-p), hidden until its build switch is on.
  const showFailedTag = campaignFailureTagPublicEnabled() && !!onFailedTagChange;
  const [tags, setTags] = useState<{ id: string; name: string; archived_at?: string | null }[]>([]);
  useEffect(() => {
    if (!showFailedTag) return;
    let live = true;
    createClient().from('tags').select('*').order('name').then(({ data }) => { if (live) setTags(data ?? []); });
    return () => { live = false; };
  }, [showFailedTag]);
  const failedTagOptions = tags.filter((tag) => !tag.archived_at);
  const failedTagName = showFailedTag && failedTag ? failedTagOptions.find((tag) => tag.id === failedTag.tagId)?.name : undefined;
  // The members and teams the replies can go to (backlog 71); null while they load.
  const showReplies = !!replies;
  const [people, setPeople] = useState<AssignOption[] | null>(null);
  useEffect(() => {
    if (!showReplies) return;
    let live = true;
    loadAssignOptions().then((options) => { if (live) setPeople(options); }).catch(() => undefined);
    return () => { live = false; };
  }, [showReplies]);
  const repliesMissing = !!replies?.value && !repliesBody(replies.value);
  const repliesName = replies?.value ? people?.find((p) => p.value === replies.value?.assign)?.name : undefined;
  // Still in review: the campaign is saved and starts by itself on approval, so it has no time, test or draft.
  const awaiting = template.status === 'PENDING';
  // Its products belong to the number chosen with them (step 3), and only a campaign can send it, so there is no test (backlog 75).
  const productTemplate = isProductTemplateKind(template.template_kind);
  const later = chosenLater && !awaiting;
  const SendIcon = awaiting ? Clock : later ? CalendarClock : Send;
  const sendLabel = awaiting ? t('scheduleSend.sendWhenApproved') : later ? t('scheduleSend.scheduleBroadcast') : t('scheduleSend.sendNow');
  const canSchedule = planAllows(usePlan(), 'campaign_scheduling');
  // datetime-local value, read in the workspace time zone, fetched fresh here because a send time
  // depends on it (the app-wide one if that read fails).
  const { timeZone: appZone } = useWorkspaceTime();
  const customRole = !!useAuth().access;
  const locale = useLocale();
  const [timeZone, setTimeZone] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fetchWorkspaceTimeZone(customRole)
      .then((zone) => { if (live) setTimeZone(zone); })
      .catch(() => { if (live) setTimeZone(appZone); });
    return () => { live = false; };
  }, [appZone, customRole]);
  // With a time per person only the day is chosen; the server starts at its beginning, for the people further east.
  const timedBlocked = awaiting ? 'awaiting' as const : versionB && holdout ? 'holdout' as const : null;
  const timed = timedBlocked ? null : sendTime?.value ?? null;
  const scheduledDate = later && scheduleAt && timeZone ? scheduleLocalToUtc(timed ? scheduleAt.slice(0, 10) + END_OF_DAY : scheduleAt, timeZone) : null;
  const scheduleValid = !later || (scheduledDate !== null && scheduledDate.getTime() > Date.now() + 60_000);
  // Test numbers are remembered per browser; storage can be unavailable (private mode).
  const [testNumbers, setTestNumbers] = useState(() => {
    try { return localStorage.getItem(TEST_NUMBERS_KEY) ?? ''; } catch { return ''; }
  });
  const [testing, setTesting] = useState(false);

  async function sendTest() {
    const phones = testNumbers.split(/[,\n]/).map((p) => p.trim()).filter(Boolean);
    if (!phones.length || phones.length > 3) {
      toast.error(t('scheduleSend.testNumbersInvalid'));
      return;
    }
    try { localStorage.setItem(TEST_NUMBERS_KEY, phones.join(', ')); } catch { /* not remembered */ }
    setTesting(true);
    try {
      // An A/B test sends both messages, A then B.
      for (const message of [{ template, variables, headerMediaUrl, sendExtras }, ...(versionB ? [versionB] : [])]) {
        const res = await authFetch('/api/broadcasts/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            templateId: message.template.id, phones, variables: message.variables, headerMediaUrl: message.headerMediaUrl?.trim() || undefined,
            ...(fromNumberId ? { whatsappConfigId: fromNumberId } : {}),
            ...(message.sendExtras && Object.keys(message.sendExtras).length ? { sendExtras: message.sendExtras } : {}),
          }),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
          toast.error(payload.code === NUMBER_NOT_ALLOWED ? te(NUMBER_NOT_ALLOWED) : payload.error || t('scheduleSend.testFailed'));
          return;
        }
        for (const r of (payload as { results: { phone: string; ok: boolean; error?: string; uncertain?: boolean }[] }).results) {
          if (r.ok) toast.success(t('scheduleSend.testSent', { phone: r.phone }));
          // It may have been sent: the server's text says so, without "not sent" around it.
          else if (r.uncertain && r.error) toast.error(r.error);
          else toast.error(t('scheduleSend.testNotSent', { phone: r.phone, error: r.error ?? '' }));
        }
      }
    } catch {
      toast.error(t('scheduleSend.testFailed'));
    } finally {
      setTesting(false);
    }
  }
  // A failed count is never shown as 0: it says so, offers Retry, and Send waits until it is known.
  const [estimatedReach, setEstimatedReach] = useState<number>(0);
  const [reachState, setReachState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [reachAttempt, setReachAttempt] = useState(0);
  // The sending number's daily limit and what it used in the last 24 hours (null: unknown or unlimited).
  const [dailyLimit, setDailyLimit] = useState<{ perDay: number; sentLast24h: number } | null>(null);
  // The number's own daily limit (backlog 79); null when it has none.
  const [ownLimit, setOwnLimit] = useState<{ perDay: number; usedToday: number } | null>(null);
  // How the people's own times fall (backlog 92); null without them, and while a choice is not valid yet.
  const [times, setTimes] = useState<SendTimePreview | null>(null);
  const timesFor = timed && sendTimeValid(timed) && scheduleValid ? JSON.stringify({ sendTime: timed, ...(scheduledDate ? { scheduledAt: scheduledDate.toISOString() } : {}) }) : null;
  // How many people each number gets, with its own limit (backlog 74); null with one number.
  const [shares, setShares] = useState<NumberShare[] | null>(null);
  const numbersFor = chosen ? JSON.stringify({ numbers: chosen }) : null;
  const mainNumberId = fromNumberId ?? (chosen ? sendingNumber?.id ?? null : null);

  useEffect(() => {
    let live = true;
    campaignReach(audience, mainNumberId, timesFor || numbersFor ? { ...JSON.parse(timesFor ?? '{}'), ...JSON.parse(numbersFor ?? '{}') } : null)
      .then((reach) => {
        if (!live) return;
        setEstimatedReach(reach.count);
        setDailyLimit(reach.dailyLimit ?? null);
        setOwnLimit(reach.ownLimit ?? null);
        setTimes(reach.times ?? null);
        setShares(reach.numbers ?? null);
        setReachState('ready');
      })
      .catch(() => { if (live) setReachState('failed'); });
    return () => { live = false; };
  }, [audience, mainNumberId, reachAttempt, timesFor, numbersFor]);
  // Warned before sending, not discovered halfway: Meta refuses business-initiated messages past the limit.
  const roomToday = dailyLimit ? Math.max(0, dailyLimit.perDay - dailyLimit.sentLast24h) : null;
  // With an own limit no more than that goes out today, so Meta's limit is compared with that part.
  const sending = numbersFor && shares ? shares : [{ id: '', people: estimatedReach, ownLimit }];
  const reachToday = sending.reduce((sum, n) => sum + (n.ownLimit ? Math.min(n.people, Math.max(0, n.ownLimit.perDay - n.ownLimit.usedToday)) : n.people), 0);
  const overDailyLimit = reachState === 'ready' && roomToday !== null && reachToday > roomToday;
  const offerEnds = [sendExtras, versionB?.sendExtras].flatMap((extras) => extras?.offerExpirationTimeMs === undefined ? []
    // The people held back by an A/B test get theirs that much later.
    : [extras.offerExpirationTimeMs - (versionB && holdout ? holdout.waitHours * 3_600_000 : 0)]);
  const shownTimes = timesFor ? times : null;
  const timeProblem = sendTimeProblem(timed, guard?.quiet_hours_enabled && template.category?.toUpperCase() === 'MARKETING'
    ? { start: guard.quiet_start, end: guard.quiet_end } : null, shownTimes, offerEnds);
  // With several numbers: the one that needs the most days.
  const spread = reachState !== 'ready' ? null : sending.flatMap(({ people, ownLimit: own }) => own ? [{ people, perDay: own.perDay, ...dailyLimitPlan({
    people, own, start: scheduledDate ?? new Date(), windowStart: sendWindow?.start ?? null, timeZone: timeZone ?? appZone,
    offerEnds, times: shownTimes,
  }) }] : []).sort((a, b) => Number(!!b.refusal) - Number(!!a.refusal) || b.days - a.days)[0] ?? null;

  const heldBack = versionB && holdout && reachState === 'ready' ? { held: holdoutSplit(estimatedReach, holdout.percent).held, hours: holdout.waitHours } : null;

  // The same number the reach route answers for `fallbackMax`, without a new count for every digit typed.
  const backupPeople = backup && backup.max !== null && reachState === 'ready' ? tBackup(({ sms: 'people', email: 'peopleEmail', both: 'peopleBoth' } as const)[backup.by ?? 'sms'], { count: Math.min(estimatedReach, backup.max) }) : null;

  const limitsText = useAudienceLimitsText();
  const audienceLabel =
    audience.type === 'all'
      ? t('scheduleSend.audienceAll')
      : audience.type === 'tags'
        ? t('scheduleSend.audienceTags')
        : audience.type === 'csv'
          ? t('scheduleSend.audienceCsv')
          : audience.type === 'segment'
            ? t('scheduleSend.audienceSegment')
            : audience.type === 'list'
              ? t('scheduleSend.audienceList')
              : t('scheduleSend.audienceField');

  return (
    <div data-support-area="campaigns.new-broadcast.schedule" className="space-y-6">
      <h2 className="text-base font-semibold text-foreground">{t('scheduleSend.title')}</h2>

      {awaiting && (
        <p className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm text-foreground">{t('scheduleSend.awaitingNote')}</p>
      )}

      {/* Broadcast Name */}
      <div>
        <label className="mb-1.5 block text-sm font-medium text-foreground">{t('scheduleSend.broadcastName')}</label>
        <Input
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder={t('scheduleSend.broadcastNamePlaceholder')}
          className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
        />
      </div>

      {/* Send from: only when the workspace has more than one number. */}
      {allNumbers.length > 1 && !productTemplate && (
        <div>
          <div className="mb-1.5 flex items-center gap-1">
            <label htmlFor="broadcast-send-from" className="text-sm font-medium text-foreground">
              {tn('picker.sendFrom')}
            </label>
            <InfoHint text={tn('picker.sendFromHelp')} />
          </div>
          <NumberSelect
            id="broadcast-send-from"
            numbers={numbers}
            value={fromNumberId}
            onChange={setFromNumberId}
            emptyLabel={
              noDefault ? null : defaultNumber
                ? tn('picker.defaultNumber', { name: numberLabel(defaultNumber, tn) })
                : tn('picker.defaultNumberUnset')
            }
            className="border-border bg-muted text-foreground h-9 w-full rounded-md border px-2 text-sm"
          />
        </div>
      )}

      {showSeveral && several && <CampaignNumbersField value={several.value} onChange={several.onChange} usable={shared} people={reachState === 'ready' && numbersFor ? shares : null} />}

      {/* Summary Card */}
      <div className="rounded-xl border border-border p-4 space-y-3">
        <p className="text-sm font-medium text-foreground">{t('scheduleSend.summary')}</p>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <p className="text-xs text-muted-foreground">{t('scheduleSend.template')}</p>
            <p className="text-foreground">{versionB ? `${tAb('versionLabel', { label: 'A' })}: ${template.name}` : template.name}</p>
            {versionB && <p className="text-foreground">{`${tAb('versionLabel', { label: 'B' })}: ${versionB.template.name}`}</p>}
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.audience')}</p>
            <p className="text-foreground">{audienceLabel}{limitsText(audience)}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.estimatedReach')}</p>
            <div className="flex items-center gap-1.5">
              {reachState === 'loading' ? (
                <Loader2 className="h-3 w-3 animate-spin text-primary" />
              ) : reachState === 'failed' ? (
                <span role="alert" className="flex flex-wrap items-center gap-x-2 text-amber-600 dark:text-amber-400">
                  {t('scheduleSend.reachFailed')}
                  <Button variant="link" size="sm" className="h-auto p-0" onClick={() => { setReachState('loading'); setReachAttempt((n) => n + 1); }}>
                    <RotateCw className="size-3.5" aria-hidden />
                    {tUi('retry')}
                  </Button>
                </span>
              ) : (
                <>
                  <Users className="h-3.5 w-3.5 text-primary" />
                  <p className="font-medium text-foreground">{estimatedReach.toLocaleString()}</p>
                </>
              )}
            </div>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.language')}</p>
            <p className="text-foreground">{template.language ?? 'en_US'}</p>
          </div>
          {templateTtlUiEnabled() && template.message_send_ttl_seconds != null && (
            <div>
              <p className="text-xs text-muted-foreground">{tt('ttl.label')}</p>
              <p className="text-foreground">{formatTtl(template.message_send_ttl_seconds, tt)}</p>
            </div>
          )}
          {sendFromLabel && (
            <div>
              <p className="text-xs text-muted-foreground">{tn('picker.sendFrom')}</p>
              <p className="text-foreground">{sendFromLabel}</p>
            </div>
          )}
        </div>
        {heldBack && (
          <p className="text-xs text-muted-foreground">{tAb('holdout.summary', { held: heldBack.held.toLocaleString(), hours: heldBack.hours })}</p>
        )}
        {versionB && !heldBack && reachState === 'ready' && estimatedReach < 2 * AB_MIN_RECIPIENTS && (
          <p className="text-xs text-muted-foreground">{tAb('smallAudience', { count: 2 * AB_MIN_RECIPIENTS })}</p>
        )}
        <CampaignCostEstimate templateId={template.id} audience={audience} />
        {costCapInfo && onCostCapChange && (
          <div className="space-y-2 border-t border-border pt-3" data-testid="campaign-cost-cap">
            <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm text-foreground">
              <span className="flex items-center gap-1">
                {tc('costCap')}
                <InfoHint text={tc('costCapHint')} />
              </span>
              <Switch checked={costCap !== null && capAvailable} disabled={!capAvailable}
                onCheckedChange={(on) => onCostCapChange(on ? { capMinor: rupeesToMinor(capText) ?? 0 } : null)} />
            </label>
            {!capAvailable && <p className="text-xs text-muted-foreground">{tc('costCapUnavailable')}</p>}
            {costCap && capAvailable && (
              <RupeeInput label={tc('costCapAmount')} value={capText}
                onChange={(text) => { setCapText(text); onCostCapChange({ capMinor: rupeesToMinor(text) ?? 0 }); }} />
            )}
            {costCapInfo.monthly_cap_minor !== null && (
              <p className="text-xs text-muted-foreground">
                {tc('costCapMonth', {
                  spent: formatMinor(costCapInfo.month_spent_minor, COST_CAP_CURRENCY, locale),
                  cap: formatMinor(costCapInfo.monthly_cap_minor, COST_CAP_CURRENCY, locale),
                })}
              </p>
            )}
          </div>
        )}
        {overDailyLimit && dailyLimit && (
          <p role="alert" className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-xs text-amber-700 dark:text-amber-400">
            {t('scheduleSend.dailyLimitWarning', {
              reach: reachToday.toLocaleString(),
              room: (roomToday ?? 0).toLocaleString(),
              limit: dailyLimit.perDay.toLocaleString(),
            })}
          </p>
        )}
        {spread && <DailyLimitNote people={spread.people} perDay={spread.perDay} metaPerDay={dailyLimit?.perDay ?? null} plan={spread} />}
      </div>

      {versionB && onHoldoutChange && (
        <AbHoldoutFields value={holdout} onChange={onHoldoutChange} clicksTracked={clicksTracked} people={reachState === 'ready' ? estimatedReach : null} />
      )}

      {/* Test send */}
      {!productTemplate && (
        <div className="rounded-xl border border-border p-4 space-y-2">
          <div className="flex items-center gap-1">
            <p className="text-sm font-medium text-foreground">{t('scheduleSend.testTitle')}</p>
            <InfoHint text={t('scheduleSend.testHint')} />
          </div>
          <div className="flex flex-wrap gap-2">
            <Input
              aria-label={t('scheduleSend.testNumbers')}
              value={testNumbers}
              onChange={(e) => setTestNumbers(e.target.value)}
              placeholder="+919876543210, +14155550123"
              className="min-w-0 flex-1 basis-60 border-border bg-muted text-foreground placeholder:text-muted-foreground"
            />
            <Button variant="outline" onClick={sendTest} disabled={awaiting || testing || !testNumbers.trim() || isProcessing}>
              {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <FlaskConical className="h-4 w-4" />}
              {t('scheduleSend.sendTest')}
            </Button>
          </div>
          {awaiting && <p className="text-xs text-muted-foreground">{t('scheduleSend.awaitingNoTest')}</p>}
        </div>
      )}

      {/* When to send */}
      <div className="rounded-xl border border-border p-4 space-y-3">
        <p className="text-sm font-medium text-foreground">{t('scheduleSend.whenLabel')}</p>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            wrap
            aria-label={t('scheduleSend.whenLabel')}
            value={later ? 'later' : 'now'}
            onValueChange={(when) => setLater(when === 'later')}
            options={[
              { value: 'now', label: t('scheduleSend.whenNow') },
              { value: 'later', label: t('scheduleSend.whenLater'), disabled: !canSchedule || awaiting },
            ]}
          />
          {!canSchedule && <UpgradeBadge />}
        </div>
        {later && (
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <DatePicker time={!timed} label={t('scheduleSend.scheduleAt')} value={timed ? scheduleAt.slice(0, 10) : scheduleAt}
                onChange={(v) => setScheduleAt(timed && v ? `${v}T${scheduleAt.slice(11) || '09:00'}` : v)} aria-describedby="broadcast-schedule-zone" className="w-60" />
              <span id="broadcast-schedule-zone" className="text-sm text-muted-foreground">
                {timeZone ? `${timeZone.replace(/_/g, ' ')} (${timeZoneShortLabel(timeZone, locale)})` : <Loader2 className="size-3.5 animate-spin" aria-label={tUi('loading')} />}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              {scheduleAt && timeZone && !scheduleValid
                ? t('scheduleSend.scheduleTooSoon')
                : timed ? tst('dayHint') : t('scheduleSend.scheduleHint')}
            </p>
          </div>
        )}
        {sendTime && (
          <SendTimeField value={timed} onChange={(value) => { sendTime.onChange(value); if (value) onSendWindowChange(null); }}
            preview={shownTimes} zone={timeZone ?? appZone} problem={timeProblem} blocked={timedBlocked} planAllows={canSchedule} />
        )}
      </div>

      {/* Quiet hours: sends outside the window wait until it opens. With a time per person their own hours replace the window. */}
      <div className="rounded-xl border border-border p-4 space-y-3 empty:hidden">
        {!timed && <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm text-foreground">
          <span className="flex items-center gap-1">
            {tc('quietHours')}
            <InfoHint text={tc('quietHoursHint')} />
          </span>
          <Switch
            checked={sendWindow !== null}
            onCheckedChange={(on) => onSendWindowChange(on ? { start: 9 * 60, end: 21 * 60 } : null)}
          />
        </label>}
        {!timed && sendWindow && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-foreground">
            <TimePicker label={tc('windowFrom')} value={formatClock(sendWindow.start)} onChange={(x) => { const v = parseClock(x); if (v !== null) onSendWindowChange({ ...sendWindow, start: v }); }} className="w-32" />
            <span className="text-muted-foreground">{tc('windowTo')}</span>
            <TimePicker label={tc('windowUntil')} value={formatClock(sendWindow.end)} onChange={(x) => { const v = parseClock(x); if (v !== null) onSendWindowChange({ ...sendWindow, end: v }); }} className="w-32" />
            <p className="w-full text-xs text-muted-foreground">
              {sendWindow.start === sendWindow.end ? tc('windowSame') : tc('windowZone', { zone: timeZone ?? 'UTC' })}
            </p>
          </div>
        )}
        {guard?.quiet_hours_enabled && template.category?.toUpperCase() === 'MARKETING' && (
          <p className="text-xs text-muted-foreground">{tc('quietHoursNote', { from: guard.quiet_start, until: guard.quiet_end })}</p>
        )}
      </div>
      {showFailedTag && onFailedTagChange && (
        <div className="rounded-xl border border-border p-4 space-y-3">
          <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm text-foreground">
            <span className="flex items-center gap-1">
              {tc('failedTag')}
              <InfoHint text={tc('failedTagHint')} />
            </span>
            <Switch checked={failedTag !== null} onCheckedChange={(on) => onFailedTagChange(on ? { tagId: '' } : null)} />
          </label>
          {failedTag && (
            <div className="space-y-3 text-sm text-foreground">
              <OptionSelect
                aria-label={tc('failedTagPick')}
                placeholder={tc('failedTagPick')}
                value={failedTagOptions.some((tag) => tag.id === failedTag.tagId) ? failedTag.tagId : ''}
                onValueChange={(tagId) => onFailedTagChange({ ...failedTag, tagId })}
                className="h-11"
                options={[{ value: '', label: tc('failedTagPick') }, ...failedTagOptions.map((tag) => ({ value: tag.id, label: tag.name }))]}
              />
              <label className="flex min-h-11 cursor-pointer items-center gap-2">
                <Checkbox
                  checked={failedTag.onlyNotOnWhatsapp === true}
                  onCheckedChange={(on) => onFailedTagChange({ ...failedTag, onlyNotOnWhatsapp: on === true })}
                />
                {tc('failedTagOnlyInvalid')}
              </label>
              <p className="text-xs text-muted-foreground">{tc('failedTagAutomationNote')}</p>
            </div>
          )}
        </div>
      )}
      {replies && <CampaignRepliesField value={replies.value} onChange={replies.onChange} quiet={replies.quiet} onQuietChange={replies.onQuietChange} people={people} />}
      {backup?.form}
      {backupPeople && <p className="text-sm text-foreground">{backupPeople}</p>}
      {/* Creating the campaign: the server answers once it is queued; sent counts show on the campaign page. */}
      {isProcessing && (
        <p role="status" className="flex items-center gap-2 rounded-xl border border-primary/20 bg-primary/5 p-4 text-sm font-medium text-foreground">
          <Loader2 className="h-4 w-4 animate-spin text-primary" />
          {t('scheduleSend.sending')}
        </p>
      )}

      {capInvalid && <p id="campaign-cost-cap-missing" role="status" className="text-sm text-destructive">{tc('costCapMissing')}</p>}
      {repliesMissing && <p id="campaign-replies-missing" role="status" className="text-sm text-destructive">{tr('missing')}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          disabled={isProcessing}
          className="text-muted-foreground"
        >
          <ChevronLeft className="h-4 w-4" />
          {t('back')}
        </Button>

        <div className="flex flex-wrap items-center gap-2">
          {onSaveDraft && !awaiting && (
            <Button
              variant="outline"
              onClick={onSaveDraft}
              disabled={!name.trim() || isProcessing}
              className="border-border text-muted-foreground hover:bg-muted disabled:opacity-50"
            >
              <Save className="h-4 w-4" />
              {t('scheduleSend.saveDraft')}
            </Button>
          )}

          <Dialog open={showConfirm} onOpenChange={(open) => setShowConfirm(open && (!backup || backup.check()))}>
          <DialogTrigger
            render={
              <Button
                disabled={!name.trim() || isProcessing || !scheduleValid || reachState !== 'ready' || (!timed && sendWindow !== null && sendWindow.start === sendWindow.end) || (showFailedTag && failedTag !== null && !failedTagName) || capInvalid || repliesMissing || !!spread?.refusal || timeProblem !== null || numbersMissing}
                aria-describedby={[capInvalid && 'campaign-cost-cap-missing', repliesMissing && 'campaign-replies-missing', spread?.refusal && DAILY_LIMIT_REFUSED_ID, timeProblem && SEND_TIME_PROBLEM_ID, numbersMissing && NUMBERS_PROBLEM_ID].filter(Boolean).join(' ') || undefined}
                className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              />
            }
          >
            <SendIcon className="h-4 w-4" />
            {sendLabel}
          </DialogTrigger>
          <DialogContent className="border-border bg-popover sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="text-popover-foreground">{t('scheduleSend.confirmTitle')}</DialogTitle>
              <DialogDescription className="text-muted-foreground">
                {awaiting ? t('scheduleSend.confirmAwaiting', { count: estimatedReach }) : t.rich('scheduleSend.confirmDesc', {
                  count: estimatedReach,
                  template: template.name,
                  b: (chunks) => (
                    <span className="font-medium text-popover-foreground">{chunks}</span>
                  ),
                })}
                {versionB && !holdout && <span className="mt-2 block">{tAb('confirm', { a: template.name, b: versionB.template.name })}</span>}
                {versionB && heldBack && (
                  <span className="mt-2 block">
                    {tAb('holdout.confirm', { held: heldBack.held.toLocaleString(), a: template.name, b: versionB.template.name, hours: heldBack.hours })}
                  </span>
                )}
                {sendFromLabel && (
                  <span className="mt-2 block">{t('scheduleSend.confirmSendFrom', { number: sendFromLabel })}</span>
                )}
                {spread && spread.days > 1 && <span className="mt-2 block">{tl('days', { people: spread.people, days: spread.days })}</span>}
                {timed && <span className="mt-2 block">{tst(`confirm.${timed.mode}`, { time: formatClock(timed.start), latest: formatClock(timed.latest) })}</span>}
                {!timed && sendWindow && (
                  <span className="mt-2 block">
                    {tc('confirmWindow', { from: formatClock(sendWindow.start), until: formatClock(sendWindow.end), zone: timeZone ?? 'UTC' })}
                  </span>
                )}
                {failedTagName && (
                  <span className="mt-2 block">{tc('confirmFailedTag', { name: failedTagName })}</span>
                )}
                {repliesName && (
                  <span className="mt-2 block">{tr('confirm', { name: repliesName })}</span>
                )}
                {backupPeople && <span className="mt-2 block">{backupPeople}</span>}
                {scheduledDate && (
                  <span className="mt-2 block">
                    {t('scheduleSend.confirmScheduled', {
                      when: `${scheduledDate.toLocaleString(undefined, { timeZone: timeZone ?? undefined, dateStyle: 'medium', ...(timed ? {} : { timeStyle: 'short' }) })} (${timeZone})`,
                    })}
                  </span>
                )}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => setShowConfirm(false)}
                className="text-muted-foreground"
              >
                {t('cancel')}
              </Button>
              <Button
                onClick={() => {
                  setShowConfirm(false);
                  onSend(scheduledDate?.toISOString(), { whatsappConfigId: mainNumberId, ...(chosen ? { numbers: chosen } : {}) });
                }}
                className="bg-primary text-primary-foreground hover:bg-primary/90"
              >
                <SendIcon className="h-4 w-4" />
                {sendLabel}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        </div>
      </div>
    </div>
  );
}
