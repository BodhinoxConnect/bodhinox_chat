'use client';

// v2.0-e: the recording of one call in the call history: "Preparing recording", then Play, a Partial chip, and Delete for
// admins. The audio element is only mounted on Play, so opening the page plays and audits nothing. Members who may not
// play (viewers) see nothing.
import { useState, type SyntheticEvent } from 'react';
import { Play, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useAuth } from '@/hooks/use-auth';
import { useFeature } from '@/hooks/use-feature';
import { authFetch } from '@/lib/auth/client';
import { hasMinRole } from '@/lib/auth/roles';
import type { CallListItem } from '@/lib/calls/call-list';
import { callRecordingPublicEnabled } from '@/lib/calls/recording-flag';
import { formatCallDuration } from './format';

export function RecordingPlayer({ call }: { call: Pick<CallListItem, 'id' | 'recording'> }) {
  const { accountRole } = useAuth();
  const mayUse = useFeature('calls.use');
  const mayDelete = useFeature('calls.settings');
  if (!call.recording || !callRecordingPublicEnabled() || !accountRole || !hasMinRole(accountRole, 'agent') || !mayUse) return null;
  return <RecordingPlayerView callId={call.id} recording={call.recording} canDelete={mayDelete && hasMinRole(accountRole, 'admin')} />;
}

/** A recorded file does not say how long it is until the player has looked for its end. */
function findDuration(event: SyntheticEvent<HTMLAudioElement>): void {
  const audio = event.currentTarget;
  if (Number.isFinite(audio.duration)) return;
  audio.addEventListener('seeked', () => { audio.currentTime = 0; void audio.play().catch(() => undefined); }, { once: true });
  audio.currentTime = 1e9;
}

export function RecordingPlayerView({ callId, recording, canDelete }: {
  callId: string; recording: NonNullable<CallListItem['recording']>; canDelete: boolean;
}) {
  const t = useTranslations('Calls.recording');
  const tLine = useTranslations('Calls.line');
  const confirm = useConfirm();
  const [open, setOpen] = useState(false);
  const [gone, setGone] = useState(false);
  const [busy, setBusy] = useState(false);

  async function remove() {
    if (!(await confirm({ title: t('deleteTitle'), body: t('deleteConfirm'), confirmLabel: t('delete'), destructive: true }))) return;
    setBusy(true);
    const response = await authFetch(`/api/calls/${callId}/recording`, { method: 'DELETE' }).catch(() => null);
    setBusy(false);
    if (!response?.ok) return void toast.error(t('deleteFailed'));
    setGone(true);
    toast.success(t('deleted'));
  }

  if (gone) return null;
  if (recording.status === 'processing') {
    return <span className="text-muted-foreground block text-xs" data-call-recording-player="processing">{t('preparing')}</span>;
  }
  const duration = formatCallDuration(recording.duration_seconds, tLine);
  return (
    <span className="mt-1 flex flex-wrap items-center gap-1.5" data-call-recording-player="ready">
      {open ? (
        // A call recording has no captions.
        <audio controls autoPlay preload="none" src={`/api/calls/${callId}/recording`} aria-label={t('player')}
          className="h-9 w-full max-w-64" onLoadedMetadata={findDuration} onError={() => { setOpen(false); toast.error(t('playFailed')); }} />
      ) : (
        <Button variant="outline" size="sm" onClick={() => setOpen(true)} data-call-recording-play>
          <Play aria-hidden="true" />{t('play')}
        </Button>
      )}
      {duration && <span className="text-muted-foreground text-xs tabular-nums">{duration}</span>}
      {recording.partial && <Badge variant="outline">{t('partial')}</Badge>}
      {canDelete && (
        <Button variant="ghost" size="icon-sm" disabled={busy} onClick={() => void remove()} aria-label={t('delete')} title={t('delete')} data-call-recording-delete>
          <Trash2 aria-hidden="true" />
        </Button>
      )}
    </span>
  );
}
