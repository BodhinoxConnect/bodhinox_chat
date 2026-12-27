'use client';

// ca3-f /calling-agent/check, only while VOICE_LINES_ENABLED is on: a person of the workspace opens up to 20 AI calls of last week and notes what they
// found. A row names no caller: the call page does, and it writes down who opened the words. The server checks every save again.
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { CalendarCheck, ChevronLeft, Loader2, Lock } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { voiceCallsShown } from '@/components/calls/call-history/call-api';
import { formatCallDuration } from '@/components/calls/call-history/format';
import { Badge } from '@/components/ui/badge';
import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageHeader } from '@/components/ui/page-header';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { formatDate } from '@/lib/format/date';
import type { CheckCall, CheckInput, CheckSheet, CheckView } from '@/lib/voice/checks';
import { CHECK_MAX, CHECK_OPT_OUTS, CHECK_TASKS } from '@/lib/voice/config';
import { refusal, useFocus, useSend } from './line-onboarding';
import { voiceCallPath } from './voice-call-row';
import { Choice, read, TALL, type General } from './voice-rules';

export function CallChecks() {
  const { data: channels } = useWorkspaceChannels();
  const t = useTranslations('Voice.checks');
  const tHome = useTranslations('Voice.home');
  if (!channels) return null;
  if (!voiceCallsShown(channels)) notFound();
  return (
    <div data-support-area="calling-agent.check" className="mx-auto w-full max-w-3xl space-y-4">
      <div>
        <Link href="/calling-agent" className="text-primary mb-2 inline-flex min-h-11 items-center gap-0.5 text-sm hover:underline sm:min-h-0">
          <ChevronLeft className="size-4 rtl:-scale-x-100" aria-hidden />{tHome('title')}
        </Link>
        <PageHeader title={tHome('check.title')} subtitle={t('help')} />
      </div>
      <Sheet />
    </div>
  );
}

const SHEET = 'call-checks';

export function Sheet() {
  const t = useTranslations('Voice.checks');
  const locale = useLocale();
  const focus = useFocus();
  const [sheet, setSheet] = useState<CheckSheet | General | null>(null);
  /** A call left the sheet while it was being checked. */
  const [gone, setGone] = useState(false);
  /** Only the newest look counts, and none that began before a save. */
  const asked = useRef(0);
  const load = useCallback(() => {
    const turn = ++asked.current;
    return read<CheckSheet>('/checks').then((found) => { if (turn === asked.current) setSheet(found); });
  }, []);
  useEffect(() => {
    const turns = asked;
    void load();
    return () => { turns.current++; };
  }, [load]);

  if (sheet === null) return <p role="status" className="text-muted-foreground text-sm">{t('loading')}</p>;
  if (sheet === 'forbidden') return <EmptyState icon={Lock} title={t('forbidden')} />;
  if (typeof sheet === 'string') return <InlineError message={t('failed')} onRetry={() => { setSheet(null); void load(); }} />;
  if (!sheet.calls.length && !gone) return <EmptyState icon={CalendarCheck} title={t('nothing')} body={t('nothingBody')} />;

  const saved = (id: string, check: CheckView) => {
    asked.current++;
    setGone(false);
    setSheet((now) => (now && typeof now !== 'string' ? { ...now, calls: now.calls.map((call) => (call.id === id ? { ...call, check } : call)) } : now));
  };
  /** The sheet as the server has it now. Shown too, unless a new week has begun: that would take away what was filled in. */
  const again = async (id: string): Promise<CheckCall | 'gone' | null> => {
    const turn = ++asked.current, found = await read<CheckSheet>('/checks');
    if (typeof found === 'string' || found.week !== sheet.week) return null;
    if (turn === asked.current) setSheet(found);
    const call = found.calls.find((one) => one.id === id);
    if (call) return call;
    // Also when somebody saved another call meanwhile and `found` is too old to show.
    setSheet((now) => (now && typeof now !== 'string' ? { ...now, calls: now.calls.filter((one) => one.id !== id) } : now));
    setGone(true);
    focus(SHEET);
    return 'gone';
  };
  /** A day of the week in India, whatever the time zone of the workspace. */
  const day = (plus: number) => formatDate(Date.parse(sheet.week) + plus * 86_400_000, { locale, timeZone: 'UTC' });
  return (
    <div id={SHEET} role="group" aria-label={t('list')} tabIndex={-1} className="space-y-4 outline-none">
      <div className="space-y-1 text-sm">
        <p>{t('week', { from: day(0), to: day(6) })}</p>
        <p className="font-medium" data-checked={sheet.calls.filter((call) => call.check).length}>{t('count', { checked: sheet.calls.filter((call) => call.check).length, total: sheet.calls.length })}</p>
        <p className="text-muted-foreground">{t('keep', { days: sheet.retention_days })}</p>
      </div>
      {gone && <p role="alert" className="text-destructive text-sm" data-check-gone>{t('gone')}</p>}
      <ul aria-label={t('list')} className="border-border/60 bg-card divide-border/60 divide-y overflow-hidden rounded-2xl border">
        {sheet.calls.map((call) => <CheckRow key={call.id} call={call} onSaved={(check) => saved(call.id, check)} onAgain={() => again(call.id)} />)}
      </ul>
    </div>
  );
}

interface RowProps { call: CheckCall; onSaved: (check: CheckView) => void; /** Reads the sheet again. Null: it could not be read. */ onAgain: () => Promise<CheckCall | 'gone' | null> }

export function CheckRow({ call, onSaved, onAgain }: RowProps) {
  const t = useTranslations('Voice.checks');
  const tCalls = useTranslations('Voice.calls');
  const tLine = useTranslations('Calls.line');
  const { formatDate } = useWorkspaceTime();
  const focus = useFocus();
  const [open, setOpen] = useState(false);
  const id = `check-${call.id}`, time = formatDate(call.started_at, 'datetime');
  return (
    <li className="space-y-3 px-4 py-3.5 text-sm" data-check-row={call.id} data-check-state={call.check ? 'checked' : 'open'}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-[1_1_14rem] space-y-1">
          <p className="flex flex-wrap items-center gap-2 font-medium tabular-nums">{time}{call.check && <Badge variant="outline">{t('checked')}</Badge>}</p>
          <p className="text-muted-foreground">
            {[tCalls(call.direction === 'inbound' ? 'incoming' : 'outgoing'), formatCallDuration(call.duration_seconds, tLine)].filter(Boolean).join(' · ')}
            {call.agent && <>{' · '}<Bdi>{call.agent}</Bdi></>}
          </p>
          <p className="text-muted-foreground">{call.words_gone ? t('wordsGone') : t('wordsUntil', { date: formatDate(call.words_until, 'datetime') })}</p>
        </div>
        {/* A new tab: what is filled in stays. */}
        <Link href={voiceCallPath(call.id)} target="_blank" rel="noopener" aria-label={t('openCall', { time })}
          className="text-primary inline-flex min-h-11 items-center font-medium hover:underline sm:min-h-0">{t('open')}</Link>
        {!open && (
          <Button id={id} type="button" variant="outline" className={TALL} aria-label={t(call.check ? 'correctCall' : 'checkCall', { time })}
            onClick={() => { setOpen(true); focus(`${id}-opening`); }}>{t(call.check ? 'correct' : 'check')}</Button>
        )}
      </div>
      {open && <CheckForm call={call} label={t('checkCall', { time })} onAgain={onAgain} onClose={() => { setOpen(false); focus(id); }}
        onSaved={(check) => { onSaved(check); setOpen(false); focus(id); }} />}
    </li>
  );
}

const YES_NO = ['yes', 'no'] as const;
const COUNTS = ['asked', 'captured', 'written', 'written_right'] as const;
type Count = (typeof COUNTS)[number];
/** The second of each two is a part of the first. */
const PART_OF: Partial<Record<Count, Count>> = { captured: 'asked', written_right: 'written' };
type Field = 'opening' | 'task' | Count | 'opt_out';
type Wrong = 'choose' | 'number' | 'more';

const countOf = (text: string) => (/^\d{1,2}$/.test(text.trim()) && Number(text) <= CHECK_MAX ? Number(text) : null);

export function CheckForm({ call, label, onSaved, onAgain, onClose }: RowProps & { label: string; onClose: () => void }) {
  const t = useTranslations('Voice.checks');
  const tLines = useTranslations('Voice.lines');
  const { busy, send } = useSend('/api/voice');
  const focus = useFocus();
  const { check } = call, id = `check-${call.id}`;
  // Nothing is chosen beforehand: an answer nobody gave would count.
  const [opening, setOpening] = useState<(typeof YES_NO)[number] | null>(check ? (check.opening_ok ? 'yes' : 'no') : null);
  const [task, setTask] = useState<CheckInput['task'] | null>(check?.task ?? null);
  const [optOut, setOptOut] = useState<CheckInput['opt_out'] | null>(check?.opt_out ?? null);
  const [counts, setCounts] = useState<Record<Count, string>>({
    asked: String(check?.asked ?? ''), captured: String(check?.captured ?? ''), written: String(check?.written ?? ''), written_right: String(check?.written_right ?? ''),
  });
  const [wrong, setWrong] = useState<Partial<Record<Field, Wrong>>>({});
  const [problem, setProblem] = useState<General | null>(null);
  const [reading, setReading] = useState(false);
  const wait = busy || reading;
  const right = (...fields: Field[]) => { setProblem(null); setWrong((now) => Object.fromEntries(Object.entries(now).filter(([field]) => !fields.includes(field as Field)))); };

  async function save() {
    if (wait) return;
    setProblem(null);
    const found = Object.fromEntries(COUNTS.map((field) => [field, countOf(counts[field])])) as Record<Count, number | null>;
    const errors: Partial<Record<Field, Wrong>> = {};
    // In the order of the form: the first one gets the focus.
    if (!opening) errors.opening = 'choose';
    if (!task) errors.task = 'choose';
    for (const field of COUNTS) {
      const whole = PART_OF[field] && found[PART_OF[field]];
      if (found[field] === null) errors[field] = 'number';
      else if (typeof whole === 'number' && found[field] > whole) errors[field] = 'more';
    }
    if (!optOut) errors.opt_out = 'choose';
    setWrong(errors);
    const [first] = Object.keys(errors);
    if (first) { focus(`${id}-${first}`); return; }

    const input = { opening_ok: opening === 'yes', task, ...found, opt_out: optOut } as CheckInput;
    const answer = await send<{ check: CheckView }>('PUT', `/checks/${call.id}`, input);
    if (!answer) return;
    let saved = answer.body?.check;
    if (!saved) {
      // The answer can be lost after the check was saved, and the call can have left the sheet.
      setReading(true);
      const now = await onAgain();
      setReading(false);
      if (now === 'gone') return;
      if (now?.check && (Object.keys(input) as (keyof CheckInput)[]).every((key) => now.check![key] === input[key])) saved = now.check;
      else {
        setProblem(refusal<never>({ status: answer.status ?? 0 }, []));
        focus(`${id}-save`);
        return;
      }
    }
    toast.success(t('saved'));
    onSaved(saved);
  }

  const count = (field: Count) => {
    const box = `${id}-${field}`, error = wrong[field];
    return (
      <div key={field} className="space-y-1">
        <Label htmlFor={box}>{t(`questions.${field}`)}</Label>
        <Input id={box} className={`${TALL} w-24`} dir="ltr" inputMode="numeric" autoComplete="off" maxLength={2} value={counts[field]} readOnly={wait}
          aria-invalid={error ? true : undefined} aria-describedby={error ? `${box}-error ${box}-hint` : `${box}-hint`}
          onChange={(e) => { const { value } = e.target; setCounts((now) => ({ ...now, [field]: value })); right(field); }} />
        {error && <p id={`${box}-error`} role="alert" className="text-destructive text-xs">{t(`errors.${error}`, { max: CHECK_MAX })}</p>}
        <p id={`${box}-hint`} className="text-muted-foreground text-xs">{t(`hints.${field}`, { max: CHECK_MAX })}</p>
      </div>
    );
  };
  const choose = (field: Field) => (wrong[field] ? t('errors.choose') : null);
  return (
    <form className="space-y-4" noValidate aria-label={label} onSubmit={(e) => { e.preventDefault(); void save(); }} data-check-form>
      <Choice id={`${id}-opening`} label={t('questions.opening')} codes={YES_NO} value={opening} text={(code) => t(`openings.${code}`)} disabled={wait}
        error={choose('opening')} onChange={(next) => { setOpening(next); right('opening'); }} />
      <Choice id={`${id}-task`} label={t('questions.task')} codes={CHECK_TASKS} value={task} text={(code) => t(`tasks.${code}`)} disabled={wait}
        error={choose('task')} onChange={(next) => { setTask(next); right('task'); }} />
      <div className="grid gap-4 sm:grid-cols-2">{COUNTS.map(count)}</div>
      <Choice id={`${id}-opt_out`} label={t('questions.opt_out')} codes={CHECK_OPT_OUTS} value={optOut} text={(code) => t(`optOuts.${code}`)} disabled={wait}
        error={choose('opt_out')} onChange={(next) => { setOptOut(next); right('opt_out'); }} />
      {problem && <p role="alert" className="text-destructive" data-check-error={problem}>{tLines(`problems.${problem}`)}</p>}
      <div className="flex flex-wrap gap-2">
        <Button id={`${id}-save`} type="submit" className={TALL} disabled={wait} aria-busy={wait || undefined}>{wait && <Loader2 aria-hidden className="animate-spin" />}{t('save')}</Button>
        <Button type="button" variant="outline" className={TALL} disabled={wait} onClick={onClose}>{t('cancel')}</Button>
      </div>
    </form>
  );
}
