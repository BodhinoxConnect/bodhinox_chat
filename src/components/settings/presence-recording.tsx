'use client';

/**
 * Recording when members are online, away or busy (backlog 315). PresenceRecordingCard on Settings › Team is where an owner or admin
 * turns it on and off and deletes what was recorded; PresenceRecordingNote tells every member on their profile, with everything
 * kept about them. Without TEAM_REPORTS_ENABLED nobody can turn it on, and both show only while recording is still on or something is recorded.
 */

import { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { Info } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/hooks/use-auth';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import type { OwnAvailability } from '@/lib/analytics/availability';
import type { PresenceRecording } from '@/lib/presence-recording';
import { SettingsBlock, SettingsGroup, SettingsSwitchRow } from './settings-row';

const ENDPOINT = '/api/presence/recording';

// The table of the Team page; most profiles never show it.
const MemberAvailabilityView = dynamic(() => import('@/components/analytics/insights/availability').then((m) => m.MemberAvailabilityView));

export interface RecordingState {
  recording: PresenceRecording | null;
  /** It can be turned on here. */
  available: boolean;
  canManage: boolean;
  hasLines: boolean;
  own?: OwnAvailability | null;
}

function useRecording(query = '') {
  const { accountId } = useAuth();
  const [state, setState] = useState<RecordingState | null>(null);
  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    authFetch(`${ENDPOINT}${query}`, { cache: 'no-store', signal: controller.signal })
      .then(async (response) => (response.ok ? ((await response.json()) as RecordingState) : null))
      .catch(() => null)
      .then((next) => { if (!controller.signal.aborted) setState(next); });
    return () => controller.abort();
  }, [accountId, query]);
  return [state, setState] as const;
}

export function PresenceRecordingNoteView({ state, name }: { state: RecordingState | null; name: string }) {
  const t = useTranslations('Settings.presenceRecording');
  const { formatDate } = useWorkspaceTime();
  const { recording, own } = state ?? {};
  if (!recording || !(recording.enabled || own)) return null;
  return (
    <div className="grid gap-3" data-presence-note="">
      <p className="flex items-start gap-2 rounded-xl border border-separator bg-muted/50 px-4 py-3 text-[13px] text-foreground">
        <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0">{recording.enabled
          ? t('memberNote', { date: formatDate(recording.since, 'date') })
          : t('ownPast', { date: formatDate(recording.changedAt, 'date') })}</span>
      </p>
      {own && <MemberAvailabilityView data={own} member={name} title={t('title')} />}
    </div>
  );
}

export function PresenceRecordingNote() {
  const [state] = useRecording('?own=1');
  const { profile, user } = useAuth();
  return <PresenceRecordingNoteView state={state} name={profile?.full_name || user?.email || ''} />;
}

export function PresenceRecordingView({ state, busy, onChange, onDelete }: {
  state: RecordingState | null;
  busy: boolean;
  onChange: (enabled: boolean) => void;
  onDelete: () => void;
}) {
  const t = useTranslations('Settings.presenceRecording');
  const { formatDate } = useWorkspaceTime();
  if (!state?.canManage) return null;
  const { recording, hasLines, available } = state;
  const enabled = recording?.enabled ?? false;
  if (!available && !enabled && !hasLines) return null;
  return (
    <SettingsGroup title={t('title')} testId="presence-recording">
      <SettingsSwitchRow title={t('switch')}
        description={recording ? t(enabled ? 'onSince' : 'offSince', { date: formatDate(enabled ? recording.since : recording.changedAt, 'date') }) : undefined}
        control={(available || enabled) && <Switch checked={enabled} disabled={busy} aria-label={t('switch')} aria-describedby="presence-recording-hint" onCheckedChange={onChange} />} />
      <SettingsBlock>
        <div id="presence-recording-hint" className="grid gap-1 text-[13px] text-muted-foreground">
          <p>{t('hint')}</p>
          <p>{t('lawHint')}</p>
        </div>
        {!enabled && hasLines && (
          <Button variant="destructive" className="mt-3 pointer-coarse:min-h-11" disabled={busy} onClick={onDelete}>{t('delete')}</Button>
        )}
      </SettingsBlock>
    </SettingsGroup>
  );
}

export function PresenceRecordingCard() {
  const t = useTranslations('Settings.presenceRecording');
  const confirm = useConfirm();
  const [state, setState] = useRecording();
  const [busy, setBusy] = useState(false);

  const send = async (init: RequestInit, done: (body: RecordingState) => void) => {
    setBusy(true);
    try {
      const response = await authFetch(ENDPOINT, init);
      const body = (await response.json().catch(() => null)) as (RecordingState & { error?: string }) | null;
      if (!response.ok || !body) toast.error(body?.error || t('failed'));
      else done(body);
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
  };
  // The switch moves only once the server has it.
  const change = (enabled: boolean) => send({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) },
    (body) => { setState(body); toast.success(t(enabled ? 'turnedOn' : 'turnedOff')); });
  const remove = async () => {
    if (!(await confirm({ title: t('deleteTitle'), body: t('deleteBody'), confirmLabel: t('delete'), destructive: true }))) return;
    await send({ method: 'DELETE' }, () => { setState((s) => s && { ...s, hasLines: false }); toast.success(t('deleted')); });
  };
  return <PresenceRecordingView state={state} busy={busy} onChange={(enabled) => void change(enabled)} onDelete={() => void remove()} />;
}
