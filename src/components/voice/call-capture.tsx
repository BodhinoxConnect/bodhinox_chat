'use client';

// ca2-a on the page of one AI call: what the call was about and the contact fields heard in it. Shows nothing while the feature is
// off (404) and when the member may not read calls (403), and only the health line, if any, when the call was not read.
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { TriangleAlert } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { InlineError } from '@/components/ui/inline-error';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import type { CallCapture as Capture, CapturedField } from '@/lib/voice/captures';
import type { VoiceCallDetail } from '@/lib/voice/review';
import { CapturedFieldList } from './captured-field-row';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** 'hidden': the feature is off, or not for this member. */
export async function fetchCapture(fetcher: Fetch, callId: string): Promise<Capture | 'hidden' | 'failed'> {
  try {
    const response = await fetcher(`/api/voice/calls/${callId}/capture`, { cache: 'no-store' });
    if (response.ok) return (await response.json()) as Capture;
    return response.status === 404 || response.status === 403 ? 'hidden' : 'failed';
  } catch {
    return 'failed';
  }
}

/** Reads again when the page read the call again (`call` is a new object then). */
export function CallCapture({ call }: { call: VoiceCallDetail }) {
  const [capture, setCapture] = useState<Capture | 'hidden' | 'failed' | null>(null);
  const [attempt, setAttempt] = useState(0);
  const decisions = useRef(0);
  useEffect(() => {
    let live = true;
    const before = decisions.current;
    // A read that failed once does not take away what is on the page.
    void fetchCapture(authFetch, call.id).then((result) => {
      // A read that started before a decision here would bring the old state back.
      if (live && before === decisions.current) setCapture((shown) => (result === 'failed' && shown && typeof shown === 'object' ? shown : result));
    });
    return () => { live = false; };
  }, [call, attempt]);
  return <CallCaptureView capture={capture} onRetry={() => setAttempt((n) => n + 1)}
    onChange={(field) => {
      decisions.current++;
      setCapture((shown) => (shown && typeof shown === 'object' ? { ...shown, fields: shown.fields && shown.fields.map((row) => (row.id === field.id ? field : row)) } : shown));
    }} />;
}

export function CallCaptureView({ capture, onChange, onRetry }: {
  capture: Capture | 'hidden' | 'failed' | null;
  onChange: (field: CapturedField) => void;
  onRetry: () => void;
}) {
  const t = useTranslations('Voice.capture');
  const { formatDate } = useWorkspaceTime();
  if (capture === null || capture === 'hidden') return null;
  if (capture === 'failed') return <InlineError message={t('failed')} onRetry={onRetry} />;
  const { summary, fields, health_topic } = capture;
  const wasRead = summary !== null || !!fields?.length;
  if (!wasRead && !health_topic) return null;
  return (
    <>
      {health_topic && (
        <p className="flex items-start gap-2 text-sm" data-voice-health>
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-500" aria-hidden />
          <span className="min-w-0 break-words">{t('healthTopic')}</span>
        </p>
      )}
      {summary && (
        <section className="space-y-3" data-voice-summary>
          <h2 className="text-headline text-foreground">{t('summary')}</h2>
          <div className="border-border/60 bg-card space-y-3 rounded-2xl border p-4 text-sm">
            <p dir="auto" className="customer-text break-words whitespace-pre-wrap">{summary.summary}</p>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="secondary">{t(`outcomes.${summary.outcome}`)}</Badge>
              <Badge variant="outline">{t(`sentiments.${summary.sentiment}`)}</Badge>
            </div>
            {summary.callback_at && <p>{t('callback', { date: formatDate(summary.callback_at, 'datetime') })}</p>}
            <p className="text-muted-foreground text-xs">{t('byAi')}</p>
          </div>
        </section>
      )}
      {/* Null: this member may not view contacts. */}
      {wasRead && fields && (
        <section className="space-y-3">
          <h2 className="text-headline text-foreground">{t('title')}</h2>
          {fields.length ? <CapturedFieldList fields={fields} onChange={onChange} /> : <p className="text-muted-foreground text-sm">{t('noneHeard')}</p>}
        </section>
      )}
    </>
  );
}
