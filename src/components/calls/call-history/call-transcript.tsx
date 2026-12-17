'use client';

// v2.0-e2: the written text of one recorded call, under the call in the chat and in the call history: Transcribe, being
// written out, the text (folded, and only read when it is opened), no speech, or why it failed. The same members as the
// recording. What was said is customer content: it is only ever rendered as plain text.
import { useEffect, useId, useState } from 'react';
import { FileText, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import { hasMinRole } from '@/lib/auth/roles';
import type { CallListItem } from '@/lib/calls/call-list';
import { callRecordingPublicEnabled } from '@/lib/calls/recording-flag';
import type { CallTranscriptState } from '@/lib/calls/transcript-limits';

const POLL_MS = 5_000;
/** After 10 minutes of reading every POLL_MS, once a minute. */
const FAST_POLLS = 120;
const SLOW_EVERY = 12;

type Answer = CallTranscriptState & { text: string | null };
type Problem = 'limit' | 'notAvailable' | 'requestFailed' | 'loadFailed';

const REASONS: Record<string, 'tooLong' | 'tooLarge' | 'unsupported' | 'missing' | 'quota'> = {
  too_long: 'tooLong', too_large: 'tooLarge', unsupported: 'unsupported', media_missing: 'missing', quota: 'quota',
};

/** `withText` false while waiting: only serving the text counts as reading it. Null when the read failed. */
export async function loadTranscript(callId: string, withText: boolean): Promise<Answer | null> {
  try {
    const response = await authFetch(`/api/calls/${callId}/transcript${withText ? '' : '?state=1'}`, { cache: 'no-store' });
    return response.ok ? ((await response.json()) as Answer) : null;
  } catch {
    return null;
  }
}

export async function requestTranscript(callId: string): Promise<Problem | null> {
  try {
    const response = await authFetch(`/api/calls/${callId}/transcript`, { method: 'POST' });
    if (response.ok) return null;
    const code = ((await response.json().catch(() => null)) as { code?: string } | null)?.code;
    return code === 'limit' ? 'limit' : code === 'not_available' ? 'notAvailable' : 'requestFailed';
  } catch {
    return 'requestFailed';
  }
}

/** Reads every 5 seconds, later once a minute, until it is no longer pending. Waits while the tab is hidden. Returns the stop. */
export function pollTranscript(callId: string, onAnswer: (answer: Answer) => void): () => void {
  let polls = 0;
  let reading = false;
  const timer = setInterval(async () => {
    if (reading || document.visibilityState !== 'visible') return;
    if (++polls > FAST_POLLS && polls % SLOW_EVERY) return;
    reading = true;
    const answer = await loadTranscript(callId, false);
    reading = false;
    if (!answer || stopped) return;
    if (answer.status !== 'pending') stop();
    onAnswer(answer);
  }, POLL_MS);
  let stopped = false;
  const stop = () => { stopped = true; clearInterval(timer); };
  return stop;
}

export function CallTranscript({ call }: { call: Pick<CallListItem, 'id' | 'recording'> }) {
  const { accountRole } = useAuth();
  const transcript = call.recording?.status === 'ready' ? call.recording.transcript : undefined;
  if (!transcript || !callRecordingPublicEnabled() || !accountRole || !hasMinRole(accountRole, 'agent')) return null;
  return <CallTranscriptView callId={call.id} initial={transcript} />;
}

export function CallTranscriptView({ callId, initial }: { callId: string; initial: CallTranscriptState }) {
  const t = useTranslations('Calls.transcript');
  const textId = useId();
  // What this line learned itself, until the list says something new.
  const [own, setOwn] = useState<CallTranscriptState | null>(null);
  const listed = `${initial.status}:${initial.error}:${initial.can_request}`;
  const [seen, setSeen] = useState(listed);
  if (seen !== listed) {
    setSeen(listed);
    setOwn(null);
  }
  const [text, setText] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const state = own ?? initial;
  const pending = state.status === 'pending';

  useEffect(() => (pending ? pollTranscript(callId, setOwn) : undefined), [callId, pending]);

  async function ask() {
    setBusy(true);
    setProblem(null);
    const failed = await requestTranscript(callId);
    if (failed) setProblem(failed);
    // Also when it was already there: somebody else may have asked first.
    else setOwn((await loadTranscript(callId, false)) ?? { status: 'pending', error: null, can_request: false });
    setBusy(false);
  }
  async function toggle() {
    if (open || text !== null) return setOpen(!open);
    setBusy(true);
    setProblem(null);
    const answer = await loadTranscript(callId, true);
    setBusy(false);
    if (answer?.text) {
      setText(answer.text);
      setOpen(true);
    } else if (answer && answer.status !== 'ready') setOwn(answer);
    else setProblem('loadFailed');
  }

  const askButton = (label: 'transcribe' | 'tryAgain') => (
    <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void ask()} data-call-transcript-ask>
      {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : <FileText aria-hidden="true" />}{t(label)}
    </Button>
  );
  return (
    <span className="text-muted-foreground mt-1 flex min-w-0 flex-col items-start gap-1 text-xs whitespace-normal" data-call-transcript={state.status}>
      {state.status === 'none' && state.can_request && askButton('transcribe')}
      {pending && (
        <span role="status" className="flex items-center gap-1.5">
          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />{t('pending')}
        </span>
      )}
      {state.status === 'empty' && <span>{t('empty')}</span>}
      {state.status === 'failed' && <span>{t(`reasons.${REASONS[state.error ?? ''] ?? 'other'}`)}</span>}
      {state.status === 'failed' && state.can_request && askButton('tryAgain')}
      {state.status === 'ready' && (
        <Button type="button" variant="ghost" size="sm" disabled={busy} aria-expanded={open} aria-controls={textId} onClick={() => void toggle()}>
          {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : <FileText aria-hidden="true" />}{t(open ? 'hide' : 'show')}
        </Button>
      )}
      {state.status === 'ready' && (
        <span id={textId} hidden={!open} dir="auto" tabIndex={open ? 0 : undefined}
          className={open ? 'text-foreground block max-h-64 w-full overflow-y-auto text-sm break-words whitespace-pre-wrap' : undefined}>
          {open ? text : null}
        </span>
      )}
      {problem && <span role="alert" className="text-destructive">{t(problem)}</span>}
    </span>
  );
}
