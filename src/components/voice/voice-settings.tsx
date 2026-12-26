'use client';

// ca1-e Settings › AI phone calls: voice on or off, recording, how long recordings are kept, the longest call, and the
// confirmation that callers are told. The settings page shows this section only while the channel state carries `voice`; the
// route and the database check everything again, the confirmation too.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { useSettingsDraft } from '@/components/settings/settings-draft';
import { SettingsPanelHead } from '@/components/settings/settings-panel-head';
import { SettingsBlock, SettingsGroup, SettingsRow, SettingsSwitchRow } from '@/components/settings/settings-row';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { stripBidi } from '@/lib/ui/bidi';
import { MAX_CALL_SECONDS, MAX_VOICE_RETENTION_DAYS, MIN_CALL_SECONDS, MIN_VOICE_RETENTION_DAYS, voiceConsentNeeded } from '@/lib/voice/config';
import type { VoiceSettingsInput, VoiceSettingsPage, VoiceSettingsView } from '@/lib/voice/settings';
import { VoiceLines } from './voice-lines';
import { VoiceRules } from './voice-rules';
import { VoiceWords } from './voice-words';

const URL = '/api/voice/settings';

/** Every length a call may have, in whole minutes. */
export const CALL_MINUTES: readonly number[] = Array.from({ length: (MAX_CALL_SECONDS - MIN_CALL_SECONDS) / 60 + 1 }, (_, i) => MIN_CALL_SECONDS / 60 + i);

/** The keeping time typed into the field, or null when it is not a whole number in range. */
export function retentionDays(text: string): number | null {
  const days = /^\d{1,3}$/.test(text.trim()) ? Number(text) : 0;
  return days >= MIN_VOICE_RETENTION_DAYS && days <= MAX_VOICE_RETENTION_DAYS ? days : null;
}

export type ConsentBox = 'hidden' | 'ask' | 'confirmed';
/** Whether the "callers are told" box is absent, asked, or shown as text with who confirmed it. */
export function consentBox(stored: VoiceSettingsView, next: { enabled: boolean; recording_mode: 'off' | 'on' }): ConsentBox {
  if (!next.enabled || next.recording_mode === 'off') return 'hidden';
  return voiceConsentNeeded(stored, next) ? 'ask' : 'confirmed';
}

/** What went wrong with a read: the three sentences the section can show. */
export const loadProblem = (status: number | undefined): 'forbidden' | 'unavailable' | 'failed' =>
  status === 403 ? 'forbidden' : status === 404 ? 'unavailable' : 'failed';

export function VoiceSettings({ onOpenWorkspace }: { onOpenWorkspace: () => void }) {
  const tSettings = useTranslations('Settings');
  const t = useTranslations('Voice.settings');
  const [page, setPage] = useState<VoiceSettingsPage | ReturnType<typeof loadProblem> | null>(null);
  const load = useCallback(async () => {
    const response = await authFetch(URL, { cache: 'no-store' }).catch(() => null);
    const body = response?.ok ? await response.json().catch(() => null) as VoiceSettingsPage | null : null;
    return body ?? loadProblem(response?.status);
  }, []);
  useEffect(() => {
    let live = true;
    void load().then((loaded) => { if (live) setPage(loaded); });
    return () => { live = false; };
  }, [load]);

  return (
    <div data-support-area="settings.voice">
      <SettingsPanelHead title={tSettings('sections.voice')} />
      <div className="space-y-10">
      {page === null ? <p role="status" className="text-muted-foreground text-sm">{t('loading')}</p>
        : typeof page === 'string' ? (
          <div role="alert" className="space-y-3 text-sm">
            <p>{t(`problems.${page}`)}</p>
            {page === 'failed' && (
              <Button type="button" variant="outline" className="min-h-11 sm:min-h-9"
                onClick={() => { setPage(null); void load().then(setPage); }}>{t('retry')}</Button>
            )}
          </div>
        ) : (
          <>
            <VoiceSettingsForm initial={page} onOpenWorkspace={onOpenWorkspace} />
            <VoiceLines><VoiceRules /></VoiceLines>
            <VoiceWords />
          </>
        )}
      </div>
    </div>
  );
}

export function VoiceSettingsForm({ initial, onOpenWorkspace }: { initial: VoiceSettingsPage; onOpenWorkspace: () => void }) {
  const t = useTranslations('Voice.settings');
  const confirm = useConfirm();
  const { formatDate } = useWorkspaceTime();
  const [stored, setStored] = useState(initial.settings);
  const [enabled, setEnabled] = useState(stored.enabled);
  const [recording, setRecording] = useState(stored.recording_mode === 'on');
  const [days, setDays] = useState(String(stored.retention_days));
  const [minutes, setMinutes] = useState(Math.round(stored.default_max_call_seconds / 60));
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  // A new object for every failed save, so the box takes the focus each time.
  const [error, setError] = useState<{ field: 'consent' | 'days' } | null>(null);
  const consentRef = useRef<HTMLElement>(null);
  const daysRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (error) (error.field === 'consent' ? consentRef : daysRef).current?.focus();
  }, [error]);

  const next = { enabled, recording_mode: recording ? 'on' as const : 'off' as const };
  const box = consentBox(stored, next);
  const workspace = initial.workspace_name?.trim() || t('thisWorkspace');

  async function save() {
    const keep = retentionDays(days);
    if (keep === null) { setError({ field: 'days' }); return; }
    if (box === 'ask' && !agreed) { setError({ field: 'consent' }); return; }
    setError(null);
    if (keep < stored.retention_days && !(await confirm({
      title: t('shorter.title', { days: keep }), body: t('shorter.body', { days: keep }), confirmLabel: t('shorter.confirm'), destructive: true,
    }))) return;
    setBusy(true);
    const body: VoiceSettingsInput = { ...next, retention_days: keep, default_max_call_seconds: minutes * 60, consent_confirmed: box === 'ask' && agreed };
    const response = await authFetch(URL, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
    const reply = await response?.json().catch(() => null) as (Partial<VoiceSettingsPage> & { code?: string }) | null;
    setBusy(false);
    if (response?.ok && reply?.settings) {
      setStored(reply.settings);
      setAgreed(false);
      toast.success(t('saved'));
    } else if (reply?.code === 'consent_required') {
      // Another admin changed the recording meanwhile: ask, and keep what was typed.
      setStored((current) => ({ ...current, consent_confirmed_at: null, consent_confirmed_by_name: null }));
      setError({ field: 'consent' });
    } else toast.error(reply?.code === 'plan_required' ? t('planRequired') : t('saveFailed'));
  }

  // Saved from the page's Save bar, which also asks before the section is left with unsaved changes.
  const storedMinutes = Math.round(stored.default_max_call_seconds / 60);
  useSettingsDraft('voice', {
    dirty: enabled !== stored.enabled || recording !== (stored.recording_mode === 'on') || days !== String(stored.retention_days)
      || minutes !== storedMinutes || agreed,
    saving: busy,
    save,
    discard: () => {
      setEnabled(stored.enabled);
      setRecording(stored.recording_mode === 'on');
      setDays(String(stored.retention_days));
      setMinutes(storedMinutes);
      setAgreed(false);
      setError(null);
    },
  });

  return (
    <SettingsGroup testId="voice-settings" footer={t('help')}>
      <SettingsSwitchRow title={t('enabled')} description={initial.plan ? t('enabledHint') : t('planRequired')}
        control={<Switch aria-label={t('enabled')} checked={enabled} disabled={busy || (!initial.plan && !stored.enabled)} onCheckedChange={setEnabled}
          data-voice-enabled />} />
      <SettingsSwitchRow title={t('recording')} description={t('recordingHint')}
        control={<Switch aria-label={t('recording')} checked={recording} disabled={busy} onCheckedChange={setRecording} data-voice-recording />} />
      {box === 'ask' && (
        <SettingsBlock>
          <label className="flex min-h-11 items-center gap-3 text-sm sm:min-h-8">
            <Checkbox ref={consentRef} checked={agreed} disabled={busy} aria-required="true" aria-invalid={error?.field === 'consent' || undefined}
              aria-describedby={error?.field === 'consent' ? 'voice-consent-error' : undefined}
              onCheckedChange={(value) => setAgreed(value === true)} data-voice-consent />
            <span>{t('consent')}</span>
          </label>
          {error?.field === 'consent' && <p id="voice-consent-error" role="alert" className="text-destructive mt-1 text-xs">{t('consentRequired')}</p>}
        </SettingsBlock>
      )}
      {box === 'confirmed' && stored.consent_confirmed_at && (
        <SettingsBlock>
          <p className="text-sm">{t('consent')}</p>
          <p className="text-muted-foreground mt-1 text-xs" data-voice-consent-by>
            {t('consentBy', { date: formatDate(stored.consent_confirmed_at, 'date'), name: stripBidi(stored.consent_confirmed_by_name ?? '') || t('formerMember') })}
          </p>
        </SettingsBlock>
      )}
      <SettingsRow label={t('retention')} hint={t('retentionHint')} htmlFor="voice-retention-days" errorId="voice-retention-error"
        error={error?.field === 'days' ? t('retentionInvalid', { min: MIN_VOICE_RETENTION_DAYS, max: MAX_VOICE_RETENTION_DAYS }) : null}>
        <Input ref={daysRef} id="voice-retention-days" type="number" inputMode="numeric" className="min-h-11 sm:min-h-9"
          min={MIN_VOICE_RETENTION_DAYS} max={MAX_VOICE_RETENTION_DAYS} value={days} disabled={busy}
          aria-invalid={error?.field === 'days' || undefined} aria-describedby={error?.field === 'days' ? 'voice-retention-error' : undefined}
          onChange={(e) => setDays(e.target.value)} />
      </SettingsRow>
      <SettingsRow label={t('longest')} hint={t('longestHint')}>
        <Select value={minutes} onValueChange={(value) => { if (value) setMinutes(value); }}>
          <SelectTrigger aria-label={t('longest')} className="min-h-11 w-full sm:min-h-9" disabled={busy} data-voice-longest>
            <SelectValue>{(value: number) => t('minutes', { count: value })}</SelectValue>
          </SelectTrigger>
          <SelectContent>{CALL_MINUTES.map((value) => <SelectItem key={value} value={value}>{t('minutes', { count: value })}</SelectItem>)}</SelectContent>
        </Select>
      </SettingsRow>
      <SettingsBlock>
        <p className="text-muted-foreground text-xs">
          {t('opener', { workspace: stripBidi(workspace) })}{' '}
          <button type="button" className="text-primary flex min-h-11 items-center text-start font-medium underline-offset-2 hover:underline sm:inline-flex sm:min-h-0" onClick={onOpenWorkspace}>
            {t('changeName')}
          </button>
        </p>
      </SettingsBlock>
    </SettingsGroup>
  );
}
