'use client';

// ca1-e /inbox/calls/ai/[id]: one AI call. Its details, the recording, the transcript and, for admins, Delete. Opening the page
// plays nothing and does not read the transcript: both are audited acts behind a button. What the AI took from the call (ca2-a) shows
// at once, and that read is audited too. The server decides who sees the call; here a
// missing call, a hidden one and one of another workspace look the same.
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ChevronLeft, PhoneOff, RotateCw, Trash2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { voiceCallsShown } from '@/components/calls/call-history/call-api';
import { formatCallDuration } from '@/components/calls/call-history/format';
import { PlayAudio } from '@/components/calls/call-history/recording-player';
import { Badge } from '@/components/ui/badge';
import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { PageHeader } from '@/components/ui/page-header';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { isVoiceLanguage } from '@/lib/voice/config';
import type { VoiceCallDetail } from '@/lib/voice/review';
import { CallCapture } from './call-capture';
import { VoiceBadges, VoiceCaller, voiceResult, VoiceStarter } from './voice-call-row';
import { CallRules } from './voice-rules';
import { VoiceTranscript } from './voice-transcript';

const LIST = '/inbox/calls';
/** What ca1-b stores: the only format of a recording until ca1-c changes it. */
const RECORDING_TYPE = 'audio/ogg; codecs=opus';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type VoiceCallProblem = 'gone' | 'forbidden' | 'failed';

export async function fetchVoiceCall(fetcher: Fetch, callId: string): Promise<VoiceCallDetail | VoiceCallProblem> {
  try {
    const response = await fetcher(`/api/voice/calls/${callId}`, { cache: 'no-store' });
    if (response.ok) return (await response.json()) as VoiceCallDetail;
    return response.status === 404 ? 'gone' : response.status === 403 ? 'forbidden' : 'failed';
  } catch {
    return 'failed';
  }
}

export type DeleteResult = 'deleted' | 'gone' | 'running' | 'failed';

export async function deleteVoiceCallRequest(fetcher: Fetch, callId: string): Promise<DeleteResult> {
  try {
    const response = await fetcher(`/api/voice/calls/${callId}`, { method: 'DELETE' });
    if (response.ok) return 'deleted';
    return response.status === 404 ? 'gone' : response.status === 409 ? 'running' : 'failed';
  } catch {
    return 'failed';
  }
}

/** False only where the browser says it cannot play Ogg with Opus (Safari before 18.4). */
export function canPlayRecording(): boolean {
  return typeof document === 'undefined' || document.createElement('audio').canPlayType(RECORDING_TYPE) !== '';
}

export function CallDetail({ callId }: { callId: string }) {
  const router = useRouter();
  const confirm = useConfirm();
  const t = useTranslations('Voice.call');
  const { data: channels, refresh } = useWorkspaceChannels();
  const [call, setCall] = useState<VoiceCallDetail | null>(null);
  const [problem, setProblem] = useState<VoiceCallProblem | null>(null);
  const [busy, setBusy] = useState(false);

  const show = useCallback((result: VoiceCallDetail | VoiceCallProblem) => {
    if (typeof result !== 'string') setCall(result);
    setProblem(typeof result === 'string' ? result : null);
  }, []);
  // Was the call deleted, or voice switched off? The channel state knows.
  useEffect(() => { if (problem === 'gone') void refresh(); }, [problem, refresh]);

  useEffect(() => {
    let live = true;
    void fetchVoiceCall(authFetch, callId).then((result) => { if (live) show(result); });
    return () => { live = false; };
  }, [callId, show]);

  async function reload() {
    setBusy(true);
    const result = await fetchVoiceCall(authFetch, callId);
    setBusy(false);
    // A read that failed once does not take away what is on the page.
    if (result === 'failed' && call) toast.error(t('failed'));
    else show(result);
  }

  async function remove() {
    if (!(await confirm({ title: t('delete.title'), body: t('delete.body'), confirmLabel: t('delete.confirm'), destructive: true }))) return;
    setBusy(true);
    const result = await deleteVoiceCallRequest(authFetch, callId);
    setBusy(false);
    if (result === 'deleted') {
      toast.success(t('delete.done'));
      router.replace(LIST);
    } else if (result === 'gone') show('gone');
    else {
      toast.error(t(result === 'running' ? 'delete.running' : 'delete.failed'));
      if (result === 'running') void reload();
    }
  }

  return (
    <CallDetailView call={call} problem={problem} off={problem === 'gone' && channels !== null && !voiceCallsShown(channels)} busy={busy}
      onReload={() => void reload()} onGone={() => show('gone')} onDelete={() => void remove()} />
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 py-2.5 sm:flex-row sm:gap-4">
      <dt className="text-muted-foreground text-sm sm:w-40 sm:shrink-0">{label}</dt>
      <dd className="min-w-0 text-sm break-words">{children}</dd>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-3">
      <h2 className="text-headline text-foreground">{title}</h2>
      {children}
    </section>
  );
}

const note = 'text-muted-foreground text-sm';

/** The page body. `call` stays null while the first read runs. */
export function CallDetailView({ call, problem, off, busy, onReload, onGone, onDelete }: {
  call: VoiceCallDetail | null;
  problem: VoiceCallProblem | null;
  /** Voice is no longer shown to this workspace at all. */
  off: boolean;
  busy: boolean;
  onReload: () => void;
  onGone: () => void;
  onDelete: () => void;
}) {
  const t = useTranslations('Voice.call');
  return (
    <div data-support-area="inbox.calls.ai" className="mx-auto w-full max-w-3xl">
      <Link href={LIST} data-voice-call-back className="text-primary mb-2 inline-flex min-h-11 items-center gap-0.5 text-sm hover:underline sm:min-h-0">
        <ChevronLeft className="size-4 rtl:-scale-x-100" aria-hidden />
        {t('back')}
      </Link>
      {problem === 'failed' ? <InlineError message={t('failed')} onRetry={onReload} />
        : problem ? (
          <div role="status" data-voice-call-problem={off ? 'off' : problem}>
            <EmptyState icon={PhoneOff} title={t(off ? 'off' : problem === 'forbidden' ? 'forbidden' : call ? 'deleted' : 'notFound')}
              action={<Link href={LIST} className="text-primary inline-flex min-h-11 items-center text-sm font-medium hover:underline">{t('toList')}</Link>} />
          </div>
        ) : !call ? (
          <div data-voice-call-loading className="space-y-2">
            <p role="status" className="sr-only">{t('loading')}</p>
            {[0, 1, 2].map((n) => <div key={n} aria-hidden className="bg-muted h-12 animate-pulse rounded-lg" />)}
          </div>
        ) : <Details call={call} busy={busy} onReload={onReload} onGone={onGone} onDelete={onDelete} />}
    </div>
  );
}

function Details({ call, busy, onReload, onGone, onDelete }: {
  call: VoiceCallDetail; busy: boolean; onReload: () => void; onGone: () => void; onDelete: () => void;
}) {
  const t = useTranslations('Voice.call');
  const tCalls = useTranslations('Voice.calls');
  const tHistory = useTranslations('Calls.history');
  const tLanguages = useTranslations('Voice.agentCalls.languages');
  const tLine = useTranslations('Calls.line');
  const locale = useLocale();
  const { formatDate } = useWorkspaceTime();
  const live = call.ended_at === null;
  const isTest = call.channel === 'web_test';
  const refresh = (
    <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={busy} onClick={onReload} data-voice-call-refresh>
      <RotateCw aria-hidden />{t('refresh')}
    </Button>
  );
  return (
    <div className="space-y-8" data-voice-call={call.id}>
      <div>
        <PageHeader title={t('title')} className="mb-3" subtitle={(
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="text-foreground me-1 font-medium" data-voice-caller><VoiceCaller call={call} /></span>
            <VoiceBadges call={call} />
            {call.returned === false && <Badge variant="destructive">{tHistory('notReturned')}</Badge>}
          </span>
        )} />
        {call.confirmation === 'not_confirmed' && <p className={note}>{t('notConfirmedHint')}</p>}
        {call.confirmation === 'cannot_check' && <p className={note}>{t('cannotCheckHint')}</p>}
        {live && <div className="flex flex-wrap items-center gap-3"><p className={note}>{t('running')}</p>{refresh}</div>}
        <dl className="divide-border mt-2 divide-y">
          <Row label={t('result')}><span data-voice-call-result>{tCalls(`results.${voiceResult(call, call.reason)}`)}</span></Row>
          {isTest && <Row label={t('startedBy')}><VoiceStarter call={call} /></Row>}
          {!isTest && <Row label={t('line')}>{call.line ? <Bdi>{call.line.label}</Bdi> : '–'}</Row>}
          <Row label={t('agent')}>{call.agent ? <Bdi>{call.agent.name}</Bdi>
            // Only a test and an answered call are sure to have had one.
            : isTest || call.answered_at ? t('deletedAgent') : '–'}</Row>
          {call.language && (
            <Row label={t('language')}>
              {isVoiceLanguage(call.language) ? tLanguages(call.language) : new Intl.DisplayNames(locale, { type: 'language' }).of(call.language)}
            </Row>
          )}
          <Row label={t('started')}>{formatDate(call.started_at, 'datetime')}</Row>
          {call.answered_at && <Row label={t('answered')}>{formatDate(call.answered_at, 'datetime')}</Row>}
          {call.ended_at && <Row label={t('ended')}>{formatDate(call.ended_at, 'datetime')}</Row>}
          {call.duration_seconds !== null && <Row label={t('talkTime')}>{formatCallDuration(call.duration_seconds, tLine)}</Row>}
          {call.ended_by && <Row label={t('endedBy')}>{t(`endedByValues.${call.ended_by === 'caller' && call.direction === 'outbound' ? 'person' : call.ended_by}`)}</Row>}
          {call.reason && <Row label={t('reason')}>{t(`reasons.${call.reason}`)}</Row>}
        </dl>
      </div>

      <CallRules call={call} onChanged={onReload} />

      {!live && call.can_review && <CallCapture call={call} />}

      <Section title={t('recording.title')}>
        {!call.can_review ? <p className={note}>{t('noReview')}</p>
          : call.recording === 'ready' ? <Recording call={call} />
            : call.recording === 'pending' ? <div className="flex flex-wrap items-center gap-3"><p className={note}>{t('recording.pending')}</p>{!live && refresh}</div>
              : <p className={note}>{t(call.recording === 'failed' ? 'recording.failed' : live ? 'recording.later' : call.past_keeping_time ? 'pastKeeping' : 'recording.none')}</p>}
      </Section>

      <Section title={t('transcript.title')}>
        {!call.can_review ? <p className={note}>{t('noReview')}</p>
          : call.has_transcript ? <VoiceTranscript callId={call.id} call={call} onGone={onGone} />
            : <p className={note}>{t(live ? 'transcript.later' : call.past_keeping_time ? 'pastKeeping' : 'transcript.none')}</p>}
      </Section>

      {call.can_delete && (
        <div className="border-border flex flex-wrap items-center gap-3 border-t pt-6">
          <Button type="button" variant="destructive" className="min-h-11 sm:min-h-9" disabled={busy || live} onClick={onDelete}
            aria-describedby={live ? 'voice-call-delete-why' : undefined} data-voice-call-delete>
            <Trash2 aria-hidden />{t('delete.button')}
          </Button>
          {live && <p id="voice-call-delete-why" className={note}>{t('delete.running')}</p>}
        </div>
      )}
    </div>
  );
}

function Recording({ call }: { call: VoiceCallDetail }) {
  const t = useTranslations('Voice.call.recording');
  const tLine = useTranslations('Calls.line');
  // This part is only ever drawn in the browser, after the call was read.
  const [playable] = useState(canPlayRecording);
  if (!playable) return <p className={note} data-voice-recording="unsupported">{t('unsupported')}</p>;
  const length = formatCallDuration(call.recording_seconds, tLine);
  return (
    <div className="flex flex-wrap items-center gap-2" data-voice-recording="ready">
      <PlayAudio src={`/api/voice/calls/${call.id}/recording`} failedText={t('playFailed')} />
      {length && <span className="text-muted-foreground text-xs tabular-nums">{length}</span>}
    </div>
  );
}
