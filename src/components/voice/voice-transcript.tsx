'use client';

// ca1-e: the written words of one AI call on its page. They are read only when the member presses "Show transcript", because
// reading is audited. A caller controls the words: plain text only, never HTML, Markdown or a link.
import { useId, useState } from 'react';
import { FileText, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import type { VoiceTranscriptPage, VoiceTurn } from '@/lib/voice/review';

type Times = { started_at: string; answered_at: string | null };
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * When a turn starts in the recording, in milliseconds. Turn times count from the start of the call and the audio from the
 * answer, so the ringing time comes off. Null when the voice service sent no time: never shown as 0:00.
 */
export function turnTime(startedMs: number | null, call: Times): number | null {
  if (startedMs === null) return null;
  return call.answered_at ? Math.max(0, startedMs - (Date.parse(call.answered_at) - Date.parse(call.started_at))) : startedMs;
}

/** "0:05", "12:40", "1:02:03". */
export function clock(ms: number): string {
  const s = Math.floor(ms / 1000);
  const two = (n: number) => String(n).padStart(2, '0');
  return s < 3600 ? `${Math.floor(s / 60)}:${two(s % 60)}` : `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}`;
}

/** One page of turns, or why there is none. 'gone': the call was deleted or may no longer be seen. */
export async function fetchTranscript(fetcher: Fetch, callId: string, fromSeq: number | null): Promise<VoiceTranscriptPage | 'gone' | 'failed'> {
  try {
    const response = await fetcher(`/api/voice/calls/${callId}/transcript${fromSeq === null ? '' : `?from_seq=${fromSeq}`}`, { cache: 'no-store' });
    if (response.ok) return (await response.json()) as VoiceTranscriptPage;
    return response.status === 404 ? 'gone' : 'failed';
  } catch {
    return 'failed';
  }
}

export function VoiceTurns({ id, turns, call }: { id?: string; turns: readonly VoiceTurn[]; call: Times }) {
  const t = useTranslations('Voice.call.transcript');
  return (
    <ol id={id} className="flex flex-col gap-3" data-voice-turns>
      {turns.map((turn) => {
        const time = turnTime(turn.started_ms, call);
        return (
          <li key={turn.seq} data-voice-turn={turn.speaker} className={cn('flex max-w-[85%] min-w-0 flex-col gap-1', turn.speaker === 'agent' ? 'self-end' : 'self-start')}>
            <span className="text-muted-foreground flex flex-wrap items-center gap-1.5 text-xs">
              <span className="font-medium">{t(`speakers.${turn.speaker}`)}</span>
              {time !== null && <span className="tabular-nums">{clock(time)}</span>}
              {turn.interrupted && <Badge variant="outline">{t('interrupted')}</Badge>}
            </span>
            <p lang={turn.language ?? undefined} dir="auto"
              className={cn('customer-text text-foreground rounded-xl px-3 py-2 text-sm break-words whitespace-pre-wrap', turn.speaker === 'agent' ? 'bg-primary-soft' : 'bg-muted')}>
              {turn.content}
            </p>
          </li>
        );
      })}
    </ol>
  );
}

/** Only for a call with stored words and a member who may read them. */
export function VoiceTranscript({ callId, call, onGone }: { callId: string; call: Times; onGone: () => void }) {
  const t = useTranslations('Voice.call.transcript');
  const listId = useId();
  const [turns, setTurns] = useState<VoiceTurn[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function read(fromSeq: number | null) {
    setBusy(true);
    setFailed(false);
    const page = await fetchTranscript(authFetch, callId, fromSeq);
    setBusy(false);
    if (page === 'gone') return onGone();
    if (page === 'failed') return setFailed(true);
    setTurns((shown) => [...(shown ?? []), ...page.turns]);
    setNext(page.next_seq);
    setOpen(true);
  }

  return (
    <div className="space-y-3">
      <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={busy} aria-expanded={open} aria-controls={open ? listId : undefined}
        onClick={() => { if (turns) setOpen(!open); else void read(null); }} data-voice-transcript-toggle>
        {busy ? <Loader2 className="animate-spin" aria-hidden /> : <FileText aria-hidden />}{t(open ? 'hide' : 'show')}
      </Button>
      {open && turns && (turns.length ? <VoiceTurns id={listId} turns={turns} call={call} /> : <p id={listId} className="text-muted-foreground text-sm">{t('none')}</p>)}
      {open && next !== null && (
        <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={busy} onClick={() => void read(next)}>{t('more')}</Button>
      )}
      {failed && <p role="alert" className="text-destructive text-sm">{t('failed')}</p>}
    </div>
  );
}
