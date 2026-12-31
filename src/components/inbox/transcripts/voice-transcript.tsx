'use client';

// The written text under a customer's voice note (v1.5-a): Transcribe, being written out, the text with Translate, no
// speech, or why it failed. Renders nothing without the provider (the switch is off). The text is the customer's: it is
// only ever rendered as plain text.

import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { FileText, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import { useVoiceTranscripts } from './context';

/** Reasons a second try cannot change. */
const FINAL_REASONS = new Set(['too_long', 'too_large', 'unsupported', 'media_expired']);
const REASONS = ['too_large', 'too_long', 'unsupported', 'media_missing', 'media_expired', 'not_configured', 'switched_off', 'quota', 'member_limit',
  'timeout', 'unavailable', 'provider_error'] as const;
type Reason = (typeof REASONS)[number];
/** Text longer than about six lines of a bubble can be folded. */
const CLAMP_CHARS = 240;

async function translate(conversationId: string, messageId: string): Promise<string | null> {
  try {
    const res = await authFetch('/api/ai/assist/translate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId, direction: 'transcript', messageId }),
    });
    const json = (await res.json().catch(() => null)) as { ok?: boolean; text?: string } | null;
    return res.ok && json?.ok && json.text ? json.text : null;
  } catch {
    return null;
  }
}

export function VoiceTranscript({ messageId }: { messageId: string }) {
  const thread = useVoiceTranscripts();
  const t = useTranslations('InboxTranscripts');
  const textId = useId();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [problem, setProblem] = useState<'limit' | 'memberLimit' | 'notAvailable' | 'requestFailed' | 'translateFailed' | null>(null);
  const [translation, setTranslation] = useState<string | null>(null);
  // A message still on its way in has no id on the server yet.
  if (!thread || messageId.startsWith('temp-')) return null;
  const row = thread.byMessage.get(messageId);

  const run = async (action: () => Promise<typeof problem>) => {
    setBusy(true);
    setProblem(null);
    setProblem(await action());
    setBusy(false);
  };
  const ask = () => run(() => thread.request(messageId));
  const askButton = (label: 'transcribe' | 'tryAgain') => (
    <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void ask()} className="-ms-2 min-h-11 sm:min-h-7">
      {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <FileText className="size-3.5" aria-hidden />}
      {t(label)}
    </Button>
  );
  const problemLine = problem && <p role="alert" className="text-destructive text-xs">{t(problem === 'memberLimit' ? 'reasons.member_limit' : problem)}</p>;
  const wrap = (children: React.ReactNode) => <div data-voice-transcript={row?.status ?? 'none'} className="mt-1 max-w-72 space-y-1">{children}</div>;

  if (!row) return thread.canTranscribe ? wrap(<>{askButton('transcribe')}{problemLine}</>) : null;
  if (row.status === 'pending') return wrap(
    <p role="status" className="text-muted-foreground flex items-center gap-1.5 text-xs">
      <Loader2 className="size-3.5 animate-spin" aria-hidden />{t('pending')}
    </p>);
  if (row.status === 'empty') return wrap(<p className="text-muted-foreground text-xs">{t('empty')}</p>);
  if (row.status === 'failed') {
    const reason: Reason = REASONS.find((code) => code === row.error_code) ?? 'provider_error';
    return wrap(
      <>
        {problem !== 'memberLimit' && <p className="text-muted-foreground text-xs">{t(`reasons.${reason}`)}</p>}
        {thread.canTranscribe && !FINAL_REASONS.has(reason) && askButton('tryAgain')}
        {problemLine}
      </>);
  }

  const text = row.text ?? '';
  const long = text.length > CLAMP_CHARS || text.split('\n').length > 6;
  return wrap(
    <>
      <p className="text-muted-foreground text-[11px] font-medium">{t('label')}</p>
      <p id={textId} dir="auto" className={cn('text-sm break-words whitespace-pre-wrap', long && !open && 'line-clamp-6')}>{text}</p>
      <div className="flex flex-wrap items-center gap-x-3 text-xs">
        {long && (
          <button type="button" aria-expanded={open} aria-controls={textId} onClick={() => setOpen((v) => !v)}
            className="min-h-11 font-medium underline-offset-2 hover:underline sm:min-h-6">{t(open ? 'showLess' : 'showMore')}</button>
        )}
        {thread.canTranslate && translation === null && (
          <button type="button" disabled={busy} className="min-h-11 font-medium underline-offset-2 hover:underline disabled:opacity-50 sm:min-h-6"
            onClick={() => void run(async () => {
              const result = await translate(thread.conversationId, messageId);
              setTranslation(result);
              return result === null ? 'translateFailed' : null;
            })}>{t(busy ? 'translating' : 'translate')}</button>
        )}
      </div>
      {translation !== null && (
        <div className="border-border/60 border-t pt-1">
          <p className="text-muted-foreground text-[11px] font-medium">{t('translation')}</p>
          <p dir="auto" className="text-sm break-words whitespace-pre-wrap">{translation}</p>
        </div>
      )}
      {problemLine}
    </>);
}
