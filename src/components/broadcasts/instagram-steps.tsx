'use client';

// Instagram campaign steps of the wizard (Campaigns redesign): write the text, or
// (backlog 69, only when the server offers it) choose a saved message or a flow,
// then review who gets it (only people inside their 24-hour window) and send, now or later.
// The phone preview is the wizard's sticky one (broadcasts/new).

import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { ChevronLeft, ArrowRight, Loader2, RotateCw, Send, UserRound } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { UpgradeBadge } from '@/components/ui/upgrade-badge';
import { Textarea } from '@/components/ui/textarea';
import type { AudienceConfig } from '@/lib/broadcast-audience';
import { estimateInstagramAudience, type InstagramAudienceCount, type InstagramContentChoice, type InstagramContents } from '@/lib/broadcasts/campaign-client';
import { timeZoneShortLabel } from '@/lib/time/workspace-time';

export const IG_TEXT_MAX = 1000;

/** What the campaign sends (backlog 69): null is the text; an empty id is not chosen yet. */
export interface InstagramContentPicker {
  value: InstagramContentChoice | null;
  onChange: (value: InstagramContentChoice | null) => void;
  /** null while loading. */
  options: InstagramContents | 'failed' | null;
  onRetry: () => void;
}

function ContentChoice({ value, onChange, options, onRetry, touched }: InstagramContentPicker & { value: InstagramContentChoice; touched: boolean }) {
  const t = useTranslations('Campaigns.wizard');
  const tUi = useTranslations('UiPrimitives');
  if (options === 'failed') return (
    <p role="alert" className="flex flex-wrap items-center gap-x-2 text-sm text-amber-600 dark:text-amber-400">
      {t('contentsFailed')}
      <Button variant="link" size="sm" className="h-auto p-0" onClick={onRetry}><RotateCw className="size-3.5" aria-hidden />{tUi('retry')}</Button>
    </p>
  );
  if (!options) return <p className="flex items-center text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-label={tUi('loading')} /></p>;
  const flow = value.type === 'flow';
  const list = flow ? options.flows : options.templates;
  if (!list.length) return <p className="text-sm text-muted-foreground">{t(flow ? 'flowEmpty' : 'savedEmpty')}</p>;
  // One that is gone (a copied campaign) counts as not chosen.
  const chosen = list.some((item) => item.id === value.id) ? value.id : '';
  const invalid = touched && !chosen;
  return (
    <div className="space-y-1.5">
      <Label htmlFor="ig-content">{t(flow ? 'flowLabel' : 'savedLabel')}</Label>
      <OptionSelect id="ig-content" value={chosen} invalid={invalid} placeholder={t(flow ? 'flowPick' : 'savedPick')}
        onValueChange={(id) => onChange({ type: value.type, id })} options={list.map((item) => ({ value: item.id, label: item.name }))} />
      {invalid ? <p role="alert" className="text-xs text-destructive">{t(flow ? 'flowPick' : 'savedPick')}</p>
        : flow && <p className="text-xs text-muted-foreground">{t('flowHint')}</p>}
    </div>
  );
}

/** Whether what the campaign sends is chosen and still there. */
const contentReady = ({ value, options }: InstagramContentPicker) => !!value && !!options && options !== 'failed'
  && (value.type === 'flow' ? options.flows : options.templates).some((item) => item.id === value.id);

export function InstagramMessageStep({ text, onTextChange, content, onNext, onBack }: {
  text: string;
  onTextChange: (text: string) => void;
  /** Absent while the server does not offer it: the text only. */
  content?: InstagramContentPicker;
  onNext: () => void;
  onBack: () => void;
}) {
  const t = useTranslations('Campaigns.wizard');
  const [touched, setTouched] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const error = touched && !text.trim() ? t('messageRequired') : null;

  function insertFirstName() {
    const el = ref.current;
    const token = '{first name}';
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? text.length;
    const next = (text.slice(0, start) + token + text.slice(end)).slice(0, IG_TEXT_MAX);
    onTextChange(next);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + token.length, start + token.length);
    });
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-base font-semibold text-foreground">{t(content ? 'steps.message' : 'messageTitle')}</h2>
      </div>
      {content && (
        <SegmentedControl wrap aria-label={t('contentLabel')} value={content.value?.type ?? 'text'}
          onValueChange={(type) => { setTouched(false); content.onChange(type === 'text' ? null : { type, id: '' }); }}
          options={[{ value: 'text', label: t('contentText') }, { value: 'template', label: t('contentSaved') }, { value: 'flow', label: t('contentFlow') }]} />
      )}
      {content?.value ? <ContentChoice {...content} value={content.value} touched={touched} /> : (
      <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label htmlFor="ig-message">{t('messageLabel')}</Label>
            <Button type="button" variant="outline" size="sm" onClick={insertFirstName}>
              <UserRound />
              {t('insertFirstName')}
            </Button>
          </div>
          <Textarea
            id="ig-message"
            ref={ref}
            rows={7}
            maxLength={IG_TEXT_MAX}
            value={text}
            placeholder={t('messagePlaceholder')}
            aria-invalid={!!error}
            aria-describedby="ig-message-hint"
            onChange={(e) => onTextChange(e.target.value)}
            onBlur={() => setTouched(true)}
            className="bg-muted"
          />
          <div id="ig-message-hint" className="flex items-start justify-between gap-2 text-xs">
            <span className={error ? 'text-destructive' : 'text-muted-foreground'}>{error ?? t('messageHint')}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">{text.length}/{IG_TEXT_MAX}</span>
          </div>
        </div>
      )}
      <div className="flex items-center justify-between border-t border-border pt-4">
        <Button variant="outline" onClick={onBack} className="text-muted-foreground">
          <ChevronLeft className="h-4 w-4" />
          {t('back')}
        </Button>
        <Button onClick={() => { setTouched(true); if (content?.value ? contentReady(content) : text.trim()) onNext(); }}>
          {t('next')}
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

/** When the campaign goes out (backlog 69). */
export interface InstagramTime {
  later: boolean;
  /** The picked day and time (datetime-local, workspace time zone). */
  at: string;
  onChange: (time: { later: boolean; at: string }) => void;
  /** The same as an instant; null when none is picked, the zone is not known yet or the clock skips it that day. */
  scheduled: Date | null;
  timeZone: string | null;
  /** The plan has scheduled campaigns. */
  allowed: boolean;
}

export function InstagramReviewStep({ name, onNameChange, sends, time, audience, audienceLabel, sending, onSend, onBack }: {
  /** Filled in with the channel and date; asked only here. */
  name: string;
  onNameChange: (name: string) => void;
  /** The saved message or flow by name; absent for a text. */
  sends?: string;
  /** Absent while the server does not offer a later time: it goes out now. */
  time?: InstagramTime;
  audience: AudienceConfig;
  audienceLabel: string;
  sending: boolean;
  onSend: () => void;
  onBack: () => void;
}) {
  const t = useTranslations('Campaigns.wizard');
  const tUi = useTranslations('UiPrimitives');
  const tw = useTranslations('Broadcasts.wizard.scheduleSend');
  const locale = useLocale();
  const [tooSoon, setTooSoon] = useState(false);
  const scheduledAt = time?.later ? time.scheduled?.toISOString() : undefined;
  const send = () => {
    if (time?.later && (!time.scheduled || time.scheduled.getTime() <= Date.now() + 60_000)) { setTooSoon(true); return; }
    onSend();
  };
  const [count, setCount] = useState<InstagramAudienceCount | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    estimateInstagramAudience(audience, scheduledAt)
      .then((c) => { if (!cancelled) { setCount(c); setFailed(false); } })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; setCount(null); };
  }, [audience, scheduledAt, attempt]);

  const outside = count ? Math.max(0, count.onInstagram - count.eligible) : 0;
  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-base font-semibold text-foreground">{t('reviewTitle')}</h2>
      </div>
      <div className="min-w-0 space-y-4">
          <dl className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
            <dt className="self-center text-muted-foreground"><Label htmlFor="campaign-name">{t('reviewName')}</Label></dt>
            <dd>
              <Input id="campaign-name" value={name} maxLength={200} placeholder={t('namePlaceholder')}
                aria-invalid={!name.trim()} onChange={(e) => onNameChange(e.target.value)} className="bg-muted" />
            </dd>
            <dt className="text-muted-foreground">{t('reviewChannel')}</dt><dd className="text-foreground">{t('channelInstagram')}</dd>
            {sends && <><dt className="text-muted-foreground">{t('steps.message')}</dt><dd className="break-words text-foreground">{sends}</dd></>}
            <dt className="text-muted-foreground">{t('reviewAudience')}</dt><dd className="break-words text-foreground">{audienceLabel}</dd>
            <dt className="text-muted-foreground">{t('reviewWhen')}</dt><dd className="text-foreground">{scheduledAt && time?.timeZone ? time.scheduled!.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: time.timeZone }) : t(time?.later ? 'reviewNoTime' : 'reviewNow')}</dd>
          </dl>
          {time && (
            <div className="space-y-3 rounded-xl border border-border p-4">
              <div className="flex flex-wrap items-center gap-2">
                <SegmentedControl wrap aria-label={tw('whenLabel')} value={time.later ? 'later' : 'now'} onValueChange={(when) => { setTooSoon(false); time.onChange({ later: when === 'later', at: time.at }); }}
                  options={[{ value: 'now', label: tw('whenNow') }, { value: 'later', label: tw('whenLater'), disabled: !time.allowed }]} />
                {!time.allowed && <UpgradeBadge />}
              </div>
              {time.later && (
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <DatePicker time label={tw('scheduleAt')} value={time.at} onChange={(at) => { setTooSoon(false); time.onChange({ later: true, at }); }} aria-describedby="ig-zone" className="w-60" />
                    <span id="ig-zone" className="text-sm text-muted-foreground">{time.timeZone ? `${time.timeZone.replace(/_/g, ' ')} (${timeZoneShortLabel(time.timeZone, locale)})` : <Loader2 className="size-3.5 animate-spin" />}</span>
                  </div>
                  <p role={tooSoon ? 'alert' : undefined} className={tooSoon ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>{tw(tooSoon ? 'scheduleTooSoon' : 'scheduleHint')}</p>
                </div>
              )}
            </div>
          )}
          <div className="rounded-xl border border-border bg-card p-4" aria-live="polite">
            {count ? (
              <>
                <p className="flex items-baseline gap-2">
                  <strong className="text-2xl font-bold tabular-nums text-foreground">{count.eligible.toLocaleString()}</strong>
                  <span className="text-sm text-muted-foreground">{t('willGetIt', { count: count.eligible })}</span>
                </p>
                <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
                  {outside > 0 && <li>{t('leftOutWindow', { count: outside })}</li>}
                  <li>{t('leftOutRule')}</li>
                  {time?.later && <li>{t('laterRule')}</li>}
                </ul>
                {!!count.outByThen && <p role="status" className="mt-2 text-sm text-amber-700 dark:text-amber-400">{t('outByThen', { count: count.outByThen })}</p>}
              </>
            ) : failed ? (
              <p role="alert" className="flex flex-wrap items-center gap-x-2 text-sm text-amber-600 dark:text-amber-400">
                {t('countFailed')}
                <Button variant="link" size="sm" className="h-auto p-0" onClick={() => { setFailed(false); setAttempt((n) => n + 1); }}>
                  <RotateCw className="size-3.5" aria-hidden />
                  {tUi('retry')}
                </Button>
              </p>
            ) : (
              <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t('counting')}</p>
            )}
          </div>
          {!time && <p className="text-xs text-muted-foreground">{t('instagramNoSchedule')}</p>}
        </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
        <Button variant="outline" onClick={onBack} disabled={sending} className="text-muted-foreground">
          <ChevronLeft className="h-4 w-4" />
          {t('back')}
        </Button>
        <Button onClick={send} disabled={sending || (!!time?.later && (!time.at || !time.timeZone)) || !name.trim() || failed || !count || count.eligible === 0}>
          {sending ? <Loader2 className="animate-spin" /> : <Send />}
          {time?.later ? tw('scheduleBroadcast') : t('sendNow')}
        </Button>
      </div>
    </div>
  );
}
