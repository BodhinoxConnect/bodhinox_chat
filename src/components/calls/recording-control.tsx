'use client';

// v2.0-e: one call's recording in the call bar: the red "Recording" dot, "Recording paused" while the call is on hold,
// the Record button when the workspace lets the agent choose, or "Not recording" when it failed. Nothing otherwise.
import { useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { recordingStore } from '@/lib/calls/recorder';
import { callRecordingPublicEnabled } from '@/lib/calls/recording-flag';
import { cn } from '@/lib/utils';

export function RecordingControl({ callId }: { callId: string }) {
  return callRecordingPublicEnabled() ? <RecordingControlOn callId={callId} /> : null;
}

function RecordingControlOn({ callId }: { callId: string }) {
  const t = useTranslations('Calls.recording');
  const read = () => recordingStore.get(callId);
  const state = useSyncExternalStore(recordingStore.subscribe, read, read);
  if (state === 'idle') return null;
  if (state === 'ask') {
    return (
      <Button variant="outline" size="sm" data-call-recording="ask" onClick={() => recordingStore.requestManual(callId)}>
        <span aria-hidden="true" className="size-2 rounded-full bg-red-600" />{t('record')}
      </Button>
    );
  }
  const label = state === 'recording' ? t('recording') : state === 'paused' ? t('paused') : t('notRecording');
  return (
    <span role="status" data-call-recording={state} className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap">
      {state === 'failed' ? null : (
        <span aria-hidden="true" className={cn('size-2 rounded-full', state === 'recording' ? 'animate-pulse bg-red-600 motion-reduce:animate-none' : 'bg-muted-foreground')} />
      )}
      {label}
    </span>
  );
}
