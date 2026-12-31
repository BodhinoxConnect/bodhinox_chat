'use client';

// v2.0-e: the workspace's call recording settings, under the numbers in Settings > WhatsApp. Admins only, and only when the
// build switch NEXT_PUBLIC_WHATSAPP_CALL_RECORDING_ENABLED is "true". Recording cannot be turned on until an admin has
// confirmed that customers are told (the server and the database refuse it too).
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { SettingsBlock, SettingsGroup, SettingsRow, SettingsSwitchRow } from '@/components/settings/settings-row';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { authFetch } from '@/lib/auth/client';
import { useFeature } from '@/hooks/use-feature';
import { callRecordingPublicEnabled } from '@/lib/calls/recording-flag';
import { MAX_RETENTION_DAYS, MIN_RETENTION_DAYS, NOTICE_TEXT_MAX, RECORDING_MODES, type RecordingMode } from '@/lib/calls/recording-limits';
import type { RecordingSettings } from '@/lib/calls/recordings';

const URL = '/api/calls/recording-settings';

export function CallRecordingCard({ canEdit }: { canEdit: boolean }) {
  const mayChange = useFeature('calls.settings');
  return canEdit && mayChange && callRecordingPublicEnabled() ? <CallRecordingLoader /> : null;
}

function CallRecordingLoader() {
  const [loaded, setLoaded] = useState<{ settings: RecordingSettings; transcripts: boolean } | null>(null);
  useEffect(() => {
    let cancelled = false;
    // Off on the server, or not allowed for this admin: nothing is shown.
    void authFetch(URL, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
      .then((body: { settings?: RecordingSettings; transcripts_available?: boolean } | null) => {
        if (!cancelled && body?.settings) setLoaded({ settings: body.settings, transcripts: body.transcripts_available === true });
      });
    return () => { cancelled = true; };
  }, []);
  return loaded ? <CallRecordingForm initial={loaded.settings} transcriptsAvailable={loaded.transcripts} /> : null;
}

/** The form, from loaded settings. `transcriptsAvailable`: this deployment can write out recorded calls (v2.0-e2). */
export function CallRecordingForm({ initial, transcriptsAvailable = false }: { initial: RecordingSettings; transcriptsAvailable?: boolean }) {
  const t = useTranslations('Calls.recording.settings');
  const [mode, setMode] = useState<RecordingMode>(initial.mode);
  const [days, setDays] = useState(String(initial.retention_days));
  const [confirmed, setConfirmed] = useState(!!initial.consent_confirmed_at);
  const [agreed, setAgreed] = useState(false);
  const [notice, setNotice] = useState(initial.notice_enabled);
  const [text, setText] = useState(initial.notice_text ?? '');
  const [transcripts, setTranscripts] = useState(initial.transcripts_enabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'consent' | 'days' | 'text' | null>(null);
  const askConsent = mode !== 'off' && !confirmed;

  async function save() {
    const retention = /^\d{1,3}$/.test(days.trim()) ? Number(days) : 0;
    const problem = askConsent && !agreed ? 'consent'
      : retention < MIN_RETENTION_DAYS || retention > MAX_RETENTION_DAYS ? 'days'
        : notice && !text.trim() ? 'text' : null;
    setError(problem);
    if (problem) return;
    setBusy(true);
    const response = await authFetch(URL, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode, retention_days: retention, consent_confirmed: askConsent && agreed, notice_enabled: notice, notice_text: text.trim() || null,
        ...(transcriptsAvailable ? { transcripts_enabled: transcripts } : {}),
      }),
    }).catch(() => null);
    const body = await response?.json().catch(() => null) as { settings?: RecordingSettings; code?: string } | null;
    setBusy(false);
    if (response?.ok && body?.settings) {
      setConfirmed(!!body.settings.consent_confirmed_at);
      setAgreed(false);
      toast.success(t('saved'));
    } else if (body?.code === 'consent_required') {
      setConfirmed(false);
      setError('consent');
    } else toast.error(t('saveFailed'));
  }

  return (
    <SettingsGroup testId="call-recording-card" title={t('title')} footer={t('help')}
      action={<Button size="sm" disabled={busy} onClick={() => void save()} data-call-recording-save>{t('save')}</Button>}>
      <SettingsRow label={t('mode')}>
        <Select value={mode} onValueChange={(value) => { if (value) setMode(value as RecordingMode); }}>
          <SelectTrigger aria-label={t('mode')} disabled={busy} data-call-recording-mode><SelectValue>{(value: RecordingMode) => t(`modes.${value}`)}</SelectValue></SelectTrigger>
          <SelectContent>{RECORDING_MODES.map((value) => <SelectItem key={value} value={value}>{t(`modes.${value}`)}</SelectItem>)}</SelectContent>
        </Select>
      </SettingsRow>
      {askConsent && (
        <SettingsBlock>
          <label className="flex min-h-11 items-center gap-3 text-sm sm:min-h-8">
            <Checkbox checked={agreed} disabled={busy} onCheckedChange={(value) => setAgreed(value === true)} data-call-recording-consent />
            <span>{t('consent')}</span>
          </label>
          {error === 'consent' && <p role="alert" className="text-destructive mt-1 text-xs">{t('consentRequired')}</p>}
        </SettingsBlock>
      )}
      <SettingsRow label={t('retention')} hint={t('retentionHint')} htmlFor="call-recording-days"
        error={error === 'days' ? t('retentionInvalid', { min: MIN_RETENTION_DAYS, max: MAX_RETENTION_DAYS }) : null}>
        <Input id="call-recording-days" type="number" inputMode="numeric" min={MIN_RETENTION_DAYS} max={MAX_RETENTION_DAYS}
          value={days} disabled={busy} onChange={(e) => setDays(e.target.value)} />
      </SettingsRow>
      <SettingsSwitchRow title={t('notice')} description={t('noticeHint')}
        control={<Switch aria-label={t('notice')} checked={notice} disabled={busy}
          onCheckedChange={(on) => { setNotice(on); if (on && !text.trim()) setText(t('noticeDefault')); }} />} />
      {notice && (
        <SettingsRow label={t('noticeText')} htmlFor="call-recording-notice" error={error === 'text' ? t('noticeTextRequired') : null}>
          <Textarea id="call-recording-notice" value={text} maxLength={NOTICE_TEXT_MAX} rows={3} disabled={busy} onChange={(e) => setText(e.target.value)} />
        </SettingsRow>
      )}
      {transcriptsAvailable && (
        <SettingsSwitchRow title={t('transcripts')} description={t('transcriptsHint')}
          control={<Switch aria-label={t('transcripts')} checked={transcripts} disabled={busy} onCheckedChange={setTranscripts} data-call-transcripts-switch />} />
      )}
      <SettingsBlock><p className="text-xs text-muted-foreground">{t('partialNote')}</p></SettingsBlock>
    </SettingsGroup>
  );
}
