'use client';

// Console: announcements (super_admin only, permission 'announcements'). A short plain-text notice
// shown above every page of the app, to every plan or only some, between two times; optionally with
// an https link and a close button. Publishing and ending early each need a reason (audited).

import { Fragment, useMemo, useState } from 'react';
import { Megaphone } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import type { PlatformAnnouncement } from '@/lib/platform/announcements';
import { platformApi, useErrorText, usePlatformData } from '../../_components/platform-api';
import { PlatformPermissionGate } from '../../_components/platform-role';
import {
  ConsoleEmpty, ConsoleError, ConsolePageHeader, ConsoleSection, ConsoleTable, DetailsRow, NoticeMessage, StatusPill, TableSkeleton,
  Td, Th, Tr, usePlanLabel, usePlanNames, widestHide, type DetailItem, type Notice, type Tone,
} from '../../_components/console-ui';
import { DatePicker } from '@/components/ui/date-picker';

const ERRORS = ['invalid', 'invalid_announcement', 'reason_required', 'unknown_plan', 'unknown_announcement'] as const;
const LIMITS = { title: 80, body: 300, reason: 10 } as const;
const STATUS_TONE: Record<PlatformAnnouncement['status'], Tone> = { active: 'green', scheduled: 'blue', ended: 'neutral' };

/** A Date as the value of an <input type="datetime-local"> in the admin's own time zone. */
const localInput = (d: Date) => {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fromLocalInput = (value: string): Date | null => {
  const d = new Date(value);
  return value && !Number.isNaN(d.getTime()) ? d : null;
};
const isHttps = (value: string) => {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

function emptyDraft() {
  const now = new Date();
  return { title: '', body: '', link: '', audience: 'all' as 'all' | 'plans', plans: [] as string[],
    startsAt: localInput(now), endsAt: localInput(new Date(now.getTime() + 7 * 86_400_000)), dismissible: true, reason: '' };
}

function AnnouncementsContent() {
  const t = useTranslations('Platform.announcements');
  const format = useFormatter();
  const planLabel = usePlanLabel();
  const { plans } = usePlanNames();
  const errorText = useErrorText();
  const { data, error, retry, setData } = usePlatformData<{ announcements: PlatformAnnouncement[] }>('/api/platform/announcements');
  const [draft, setDraft] = useState(emptyDraft);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Notice>(null);
  const [ending, setEnding] = useState<PlatformAnnouncement | null>(null);
  const [endReason, setEndReason] = useState('');
  const [endMessage, setEndMessage] = useState<Notice>(null);

  const starts = fromLocalInput(draft.startsAt);
  const ends = fromLocalInput(draft.endsAt);
  const linkOk = !draft.link.trim() || isHttps(draft.link.trim());
  const datesOk = !!starts && !!ends && ends > starts && ends.getTime() > Date.now();
  const ready = draft.title.trim().length > 0 && linkOk && datesOk && (draft.audience === 'all' || draft.plans.length > 0)
    && draft.reason.trim().length >= LIMITS.reason;

  const set = <K extends keyof ReturnType<typeof emptyDraft>>(key: K, value: ReturnType<typeof emptyDraft>[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));
  const when = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium', timeStyle: 'short' });
  const audienceText = (a: PlatformAnnouncement) => (a.audience ? a.audience.map((id) => planLabel(id)).join(', ') : t('allPlans'));

  async function publish(event: React.FormEvent) {
    event.preventDefault();
    if (!ready || !starts || !ends) return;
    setBusy(true);
    setMessage(null);
    try {
      const { announcement } = await platformApi<{ announcement: PlatformAnnouncement }>('/api/platform/announcements', {
        body: {
          title: draft.title.trim(), body: draft.body.trim() || null, link: draft.link.trim() || null,
          audience: draft.audience === 'all' ? 'all' : draft.plans, startsAt: starts.toISOString(), endsAt: ends.toISOString(),
          dismissible: draft.dismissible, reason: draft.reason.trim(),
        },
      });
      setData({ announcements: [announcement, ...(data?.announcements ?? [])] });
      setDraft(emptyDraft());
      setMessage({ text: t('published') });
    } catch (e) {
      setMessage({ text: errorText(e, ERRORS, (code) => t(`errors.${code}`)), error: true });
    } finally {
      setBusy(false);
    }
  }

  async function endNow() {
    if (!ending) return;
    setBusy(true);
    setEndMessage(null);
    try {
      const result = await platformApi<{ announcement: PlatformAnnouncement }>(`/api/platform/announcements/${ending.id}/end`,
        { body: { reason: endReason.trim() } });
      setData({ announcements: (data?.announcements ?? []).map((a) => (a.id === result.announcement.id ? result.announcement : a)) });
      setEnding(null);
      setMessage({ text: t('ended') });
    } catch (e) {
      setEndMessage({ text: errorText(e, ERRORS, (code) => t(`errors.${code}`)), error: true });
    } finally {
      setBusy(false);
    }
  }

  const list = data?.announcements ?? null;
  const planOptions = useMemo(() => plans ?? [], [plans]);

  return (
    <div className="flex flex-col gap-6" data-support-area="platform.announcements">
      <ConsolePageHeader title={t('title')} description={t('intro')} />
      {!ending && <NoticeMessage notice={message} />}
      <div className="grid items-start gap-6 2xl:grid-cols-[minmax(0,1fr)_26rem]">
        <div className="flex min-w-0 flex-col gap-3">
          {error ? <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} /> : null}
          {!list && !error && <TableSkeleton columns={4} rows={3} />}
          {list && list.length === 0 && <ConsoleEmpty icon={Megaphone} title={t('empty')} body={t('emptyBody')} />}
          {list && list.length > 0 && (
            <ConsoleTable label={t('title')} testId="platform-announcements">
              <thead>
                <tr>
                  <Th>{t('columns.announcement')}</Th>
                  <Th hide="xl">{t('columns.audience')}</Th>
                  <Th hide="3xl">{t('columns.when')}</Th>
                  <Th>{t('columns.status')}</Th>
                  <Th><span className="sr-only">{t('columns.actions')}</span></Th>
                </tr>
              </thead>
              <tbody>
                {list.map((a) => {
                  const whenText = t('window', { start: when(a.startsAt), end: when(a.endedAt ?? a.endsAt) });
                  const details: DetailItem[] = [[t('columns.audience'), audienceText(a), 'xl'], [t('columns.when'), whenText, '3xl']];
                  return (
                    <Fragment key={a.id}>
                      <Tr joined={widestHide(details)}>
                        <Td className="max-w-[22rem] whitespace-normal">
                          <p className="text-foreground font-medium break-words">{a.title}</p>
                          {a.body && <p className="text-muted-foreground mt-0.5 line-clamp-2 text-xs break-words whitespace-pre-line">{a.body}</p>}
                          {a.link && <p className="text-muted-foreground mt-0.5 truncate text-xs" title={a.link}>{a.link}</p>}
                        </Td>
                        <Td hide="xl" className="max-w-[14rem] whitespace-normal">{audienceText(a)}</Td>
                        <Td hide="3xl" className="text-muted-foreground">{whenText}</Td>
                        <Td><StatusPill tone={STATUS_TONE[a.status]}>{t(`statuses.${a.status}`)}</StatusPill></Td>
                        <Td align="right">
                          {a.status !== 'ended' && (
                            <Button type="button" size="sm" variant="outline"
                              onClick={() => { setEnding(a); setEndReason(''); setEndMessage(null); setMessage(null); }}>
                              {t('endNow')}
                            </Button>
                          )}
                        </Td>
                      </Tr>
                      <DetailsRow colSpan={5} items={details} />
                    </Fragment>
                  );
                })}
              </tbody>
            </ConsoleTable>
          )}
        </div>

        <ConsoleSection title={t('newTitle')} description={t('newHelp')} className="w-full max-w-2xl 2xl:max-w-none">
          <form onSubmit={publish} className="flex flex-col gap-4" data-testid="announcement-form">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="announcement-title">{t('fields.title')}</Label>
              <Input id="announcement-title" required maxLength={LIMITS.title} value={draft.title}
                onChange={(e) => set('title', e.target.value.replace(/[\r\n]/g, ' '))} />
              <p className="text-footnote text-muted-foreground">{t('left', { count: LIMITS.title - draft.title.length })}</p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="announcement-body">{t('fields.body')}</Label>
              <Textarea id="announcement-body" maxLength={LIMITS.body} value={draft.body} onChange={(e) => set('body', e.target.value)} />
              <p className="text-footnote text-muted-foreground">{t('plainText')} {t('left', { count: LIMITS.body - draft.body.length })}</p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="announcement-link">{t('fields.link')}</Label>
              <Input id="announcement-link" type="url" inputMode="url" placeholder="https://" maxLength={500} value={draft.link}
                aria-invalid={!linkOk || undefined} onChange={(e) => set('link', e.target.value)} />
              <p className={linkOk ? 'text-footnote text-muted-foreground' : 'text-footnote text-destructive'}>{t('linkHelp')}</p>
            </div>
            <div className="flex flex-col gap-2">
              <span className="text-sm font-medium" id="announcement-audience">{t('fields.audience')}</span>
              <SegmentedControl aria-label={t('fields.audience')} value={draft.audience} onValueChange={(v) => set('audience', v)}
                options={[{ value: 'all', label: t('allPlans') }, { value: 'plans', label: t('somePlans') }]} />
              {draft.audience === 'plans' && (
                <div role="group" aria-labelledby="announcement-audience" className="flex flex-wrap gap-x-5 gap-y-2 pt-1">
                  {planOptions.map((p) => (
                    <label key={p.id} className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
                      <Checkbox checked={draft.plans.includes(p.id)}
                        onCheckedChange={(checked) => set('plans', checked === true ? [...draft.plans, p.id] : draft.plans.filter((x) => x !== p.id))} />
                      {planLabel(p.id, p.name)}
                    </label>
                  ))}
                </div>
              )}
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="announcement-starts">{t('fields.startsAt')}</Label>
                <DatePicker id="announcement-starts" time label={t('fields.startsAt')} value={draft.startsAt} onChange={(v) => set('startsAt', v)} variant="field" />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="announcement-ends">{t('fields.endsAt')}</Label>
                <DatePicker id="announcement-ends" time label={t('fields.endsAt')} value={draft.endsAt} onChange={(v) => set('endsAt', v)} min={draft.startsAt} invalid={(!!draft.endsAt && !datesOk) || undefined} variant="field" />
              </div>
            </div>
            {!datesOk && <p className="text-footnote text-destructive">{t('datesHelp')}</p>}
            <label className="flex min-h-11 items-center justify-between gap-3 text-sm">
              <span>
                <span className="font-medium">{t('fields.dismissible')}</span>
                <span className="text-footnote text-muted-foreground block">{t('dismissibleHelp')}</span>
              </span>
              <Switch checked={draft.dismissible} onCheckedChange={(checked) => set('dismissible', checked === true)} />
            </label>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="announcement-reason">{t('fields.reason')}</Label>
              <Textarea id="announcement-reason" required minLength={LIMITS.reason} maxLength={500} value={draft.reason}
                onChange={(e) => set('reason', e.target.value)} />
              {draft.reason.trim().length < LIMITS.reason && <p className="text-footnote text-muted-foreground">{t('reasonHelp')}</p>}
            </div>
            <Button type="submit" className="self-start" disabled={busy || !ready}>{t('publish')}</Button>
          </form>
        </ConsoleSection>
      </div>

      <Dialog open={ending !== null} onOpenChange={(open) => { if (!open) setEnding(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('endTitle')}</DialogTitle>
            <DialogDescription>{ending?.title}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4">
            <p className="text-callout">{t('endBody')}</p>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="announcement-end-reason">{t('fields.reason')}</Label>
              <Textarea id="announcement-end-reason" maxLength={500} value={endReason} onChange={(e) => setEndReason(e.target.value)} />
              {endReason.trim().length < LIMITS.reason && <p className="text-footnote text-muted-foreground">{t('reasonHelp')}</p>}
            </div>
            <NoticeMessage notice={endMessage} />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setEnding(null)}>{t('cancel')}</Button>
            <Button type="button" variant="destructive" disabled={busy || endReason.trim().length < LIMITS.reason} onClick={() => void endNow()}>
              {t('endNow')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function PlatformAnnouncementsPage() {
  return <PlatformPermissionGate permission="announcements"><AnnouncementsContent /></PlatformPermissionGate>;
}
