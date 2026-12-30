'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { BellRing, Loader2, Monitor, Moon } from 'lucide-react';
import { toast } from 'sonner';

import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import type { NotificationPreference } from '@/lib/notifications/preferences';
import { currentPushSubscription, disablePush, enablePush, pushSupported, type PushStatus } from '@/lib/notifications/push-client';
import { publishQuietHours, type MessageSoundView } from '@/lib/notifications/message-sound-store';
import { QUIET_HOURS_EVENT } from '@/lib/notifications/quiet-hours-store';
import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import type { AlertChannel } from './alert-channel-table';
import { BrowserNotificationRows } from './browser-notifications-card';
import { FailureSummaryCard } from './failure-summary-card';
import { InstantAlertsCard } from './instant-alerts-card';
import { MemberAlertDefaultsCard } from './member-alert-defaults-card';
import { MessageSoundCard } from './message-sound-card';
import { SettingsPanelHead } from './settings-panel-head';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup, SettingsLoading, SettingsSwitchRow } from './settings-row';
import { useSettingsDraft } from './settings-draft';
import { TimePicker } from '@/components/ui/date-picker';

const ENDPOINT = '/api/notifications/preferences';

type GroupKey = 'chats' | 'campaigns' | 'bookings' | 'workspace';
/** One card per topic. An event not named here lands in the last card, so a new one is never hidden. */
const CHANNELS: AlertChannel[] = ['in_app', 'email', 'push'];
export const GROUPS: { key: GroupKey; events: NotificationPreference['event'][] }[] = [
  { key: 'chats', events: ['assigned_message', 'conversation_assigned', 'mention', 'sla_breach', 'hot_lead'] },
  { key: 'campaigns', events: ['campaign_finished', 'template_rejected', 'number_quality'] },
  { key: 'bookings', events: ['appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'appointment_no_show'] },
  { key: 'workspace', events: [] },
];
const GROUPED = new Set(GROUPS.flatMap((group) => group.events));

interface QuietView {
  enabled: boolean;
  start: string;
  end: string;
  time_zone: string;
  allow_mentions: boolean;
}
interface PreviewView {
  available: boolean;
  enabled: boolean;
  forbidden: boolean;
  can_manage: boolean;
}
interface Draft {
  preferences: NotificationPreference[];
  quiet: QuietView;
  push_preview: boolean;
}
interface Loaded extends Omit<Draft, 'push_preview'> {
  email_available: boolean;
  push_available: boolean;
  preview: PreviewView;
  instant_alerts: boolean;
  failure_summary: boolean;
  message_sound?: MessageSoundView;
  /** A03 (236): events whose in-app alert is always on; its switch is shown on and cannot be changed. */
  in_app_fixed?: readonly string[];
}
interface Answer {
  preferences: NotificationPreference[];
  email_available: boolean;
  push_available: boolean;
  quiet_hours: QuietView;
  push_preview: PreviewView;
  instant_alerts?: boolean;
  failure_summary?: boolean;
  message_sound?: MessageSoundView;
  in_app_fixed?: string[];
}

const NO_PREVIEW: PreviewView = { available: false, enabled: false, forbidden: false, can_manage: false };
export const toLoaded = (data: Answer): Loaded => ({
  preferences: data.preferences, quiet: data.quiet_hours, preview: data.push_preview ?? NO_PREVIEW,
  email_available: data.email_available, push_available: data.push_available, instant_alerts: data.instant_alerts === true,
  failure_summary: data.failure_summary === true, message_sound: data.message_sound, in_app_fixed: data.in_app_fixed,
});
const toDraft = (loaded: Loaded): Draft => ({ preferences: loaded.preferences, quiet: loaded.quiet, push_preview: loaded.preview.enabled });

/** What the save sends (pure); the preview choice only while previews are available. */
export function preferencesBody(draft: Draft, quiet: QuietView, previewAvailable: boolean) {
  return { preferences: draft.preferences, quiet_hours: quiet, ...(previewAvailable ? { push_preview: draft.push_preview } : {}) };
}

/** Whether the draft differs from what is stored (pure). */
export function preferencesDirty(draft: Draft, loaded: Loaded): boolean {
  return JSON.stringify(draft) !== JSON.stringify(toDraft(loaded));
}

const browserZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};

/** The quiet-hours field error for a draft, or null (pure). */
export function quietHoursError(quiet: QuietView): 'sameTimes' | null {
  return quiet.enabled && (!quiet.start || !quiet.end || quiet.start === quiet.end) ? 'sameTimes' : null;
}

/** The two v3.0-g cards. The answer has no message_sound while MESSAGE_SOUND_ENABLED is off: then nothing is drawn or asked. */
export function MessageSoundSection({ sound }: { sound: MessageSoundView | undefined }) {
  if (!sound) return null;
  return (
    <>
      <MessageSoundCard initial={sound} />
      <MemberAlertDefaultsCard />
    </>
  );
}

/** Names and messages in push alerts: the member's own switch, and for admins the workspace rule over it. */
export function PushPreviewGroup({ preview, checked, saving, policyBusy, onChange, onForbid }: {
  preview: PreviewView;
  checked: boolean;
  saving: boolean;
  policyBusy: boolean;
  onChange: (value: boolean) => void;
  onForbid: (value: boolean) => void;
}) {
  const t = useTranslations('PushPreview');
  if (!preview.available) return null;
  return (
    <SettingsGroup title={t('groupTitle')}>
      <SettingsSwitchRow title={t('memberTitle')} description={t(preview.forbidden ? 'forbiddenHint' : 'memberHint')}
        control={<Switch checked={checked && !preview.forbidden} disabled={saving || preview.forbidden} aria-label={t('memberTitle')} onCheckedChange={onChange} />} />
      {preview.can_manage && (
        <SettingsSwitchRow title={t('workspaceTitle')} description={t('workspaceHint')}
          control={<Switch checked={preview.forbidden} disabled={policyBusy} aria-label={t('workspaceTitle')} onCheckedChange={onForbid} />} />
      )}
    </SettingsGroup>
  );
}

/**
 * Settings › Notifications: per event, in-app, email digest and browser push;
 * quiet hours (email and push pause, in-app still collects, mentions can pass);
 * this browser's push, desktop alerts while the app is open, and one test. The grid and quiet hours are one draft saved
 * from the shared Unsaved changes bar. Any member manages their own; the email
 * column is off limits without email delivery, the push column without VAPID keys.
 */
export function NotificationPreferences({ className }: { className?: string }) {
  const t = useTranslations('NotificationPreferences');
  const events = useTranslations('NotificationEvents');
  const tr = useTranslations('SettingsRedesign.notifications');
  const tp = useTranslations('PushPreview');
  const { accountId } = useAuth();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(0);
  const [showErrors, setShowErrors] = useState(false);
  const [push, setPush] = useState<PushStatus | null>(null);
  const [thisBrowser, setThisBrowser] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [policyBusy, setPolicyBusy] = useState(false);

  const apply = useCallback((data: Loaded) => {
    setLoaded(data);
    setDraft(toDraft(data));
    window.dispatchEvent(new CustomEvent(QUIET_HOURS_EVENT, { detail: data.quiet }));
  }, []);

  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setError(false);
      try {
        const response = await authFetch(ENDPOINT, { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error('load');
        const data = (await response.json()) as Answer;
        if (!controller.signal.aborted) apply(toLoaded(data));
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [accountId, retry, apply]);

  useEffect(() => {
    if (!accountId) return;
    let live = true;
    void authFetch('/api/notifications/push-subscriptions', { cache: 'no-store' })
      .then(async (r) => (r.ok ? ((await r.json()) as PushStatus) : null))
      .then((status) => { if (live) setPush(status); })
      .catch(() => undefined);
    void currentPushSubscription().then((sub) => { if (live) setThisBrowser(Boolean(sub)); }).catch(() => undefined);
    return () => { live = false; };
  }, [accountId]);

  const dirty = Boolean(loaded && draft) && preferencesDirty(draft!, loaded!);

  const save = useCallback(async () => {
    if (!draft) return false;
    if (quietHoursError(draft.quiet)) {
      setShowErrors(true);
      toast.error(tr('checkFields'));
      return false;
    }
    // Switched off, the (hidden) times are not checked on screen; keep the stored ones if they are not valid.
    const timesValid = Boolean(draft.quiet.start && draft.quiet.end && draft.quiet.start !== draft.quiet.end);
    const quiet = timesValid || !loaded ? draft.quiet : { ...draft.quiet, start: loaded.quiet.start, end: loaded.quiet.end };
    setSaving(true);
    try {
      const response = await authFetch(ENDPOINT, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(preferencesBody(draft, { ...quiet, time_zone: browserZone() }, Boolean(loaded?.preview.available))),
      });
      if (!response.ok) throw new Error('save');
      const stored = toLoaded((await response.json()) as Answer);
      apply(stored);
      publishQuietHours(stored.quiet);
      setShowErrors(false);
      toast.success(tr('saved'));
      return true;
    } catch {
      toast.error(t('saveFailed'));
      return false;
    } finally {
      setSaving(false);
    }
  }, [draft, loaded, apply, t, tr]);

  const discard = useCallback(() => {
    if (loaded) setDraft(toDraft(loaded));
    setShowErrors(false);
  }, [loaded]);

  useSettingsDraft('notifications', { dirty, saving, save, discard });

  const toggle = (event: NotificationPreference['event'], channel: AlertChannel, value: boolean) =>
    setDraft((d) => (d ? { ...d, preferences: d.preferences.map((p) => (p.event === event ? { ...p, [channel]: value } : p)) } : d));
  const setQuiet = (patch: Partial<QuietView>) =>
    setDraft((d) => (d ? { ...d, quiet: { ...d.quiet, ...patch } } : d));

  // Saved at once (it is the workspace's rule, not part of the member's draft).
  const setForbidden = async (forbidden: boolean) => {
    setPolicyBusy(true);
    try {
      const response = await authFetch('/api/notifications/push-preview-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forbidden }),
      });
      if (!response.ok) throw new Error('policy');
      setLoaded((l) => (l ? { ...l, preview: { ...l.preview, forbidden } } : l));
      toast.success(tp('policySaved'));
    } catch {
      toast.error(tp('policyFailed'));
    } finally {
      setPolicyBusy(false);
    }
  };

  const turnOnPush = async () => {
    if (!push?.public_key) return;
    setPushBusy(true);
    const result = await enablePush(push.public_key, { title: tr('pushTitle'), body: tr('pushBody') });
    setPushBusy(false);
    if (result === 'enabled') {
      setThisBrowser(true);
      setPush((p) => (p ? { ...p, devices: p.devices + (thisBrowser ? 0 : 1) } : p));
      toast.success(tr('pushOn'));
    } else toast.error(tr(result === 'denied' ? 'pushDenied' : result === 'unsupported' ? 'pushUnsupported' : 'pushFailed'));
  };
  const turnOffPush = async () => {
    setPushBusy(true);
    await disablePush();
    setPushBusy(false);
    setThisBrowser(false);
    setPush((p) => (p ? { ...p, devices: Math.max(0, p.devices - 1) } : p));
    toast.success(tr('pushOff'));
  };

  const sendTest = async () => {
    setTesting(true);
    try {
      if (loaded?.push_available && thisBrowser) {
        const response = await authFetch('/api/notifications/push-test', { method: 'POST' });
        const body = (await response.json().catch(() => ({}))) as { sent?: number };
        if (!response.ok || !body.sent) throw new Error('push');
        toast.success(tr('testSent'));
      } else if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        new Notification(tr('pushTitle'), { body: tr('testBody'), tag: 'bodhinox-test' });
        toast.success(tr('testShown'));
      } else {
        toast.error(tr('testNeedsPermission'));
      }
    } catch {
      toast.error(tr('testFailed'));
    } finally {
      setTesting(false);
    }
  };

  const columnLabel = (channel: AlertChannel) => (channel === 'in_app' ? events('inApp') : channel === 'email' ? events('email') : tr('push'));
  // A column nobody can use is left out; email stays while one is still on, so it can be switched off.
  const columns = loaded && draft
    ? CHANNELS.filter((channel) => channel === 'in_app' || (channel === 'push' ? loaded.push_available : loaded.email_available || loaded.preferences.some((p) => p.email)))
    : [];
  const quietErr = showErrors && draft ? quietHoursError(draft.quiet) : null;

  return (
    <section data-support-area="settings.notifications" className={cn('space-y-6', className)}>
      <SettingsPanelHead title={t('title')} description={t('description')} note />
      {loading ? (
        <SettingsLoading rows={5} />
      ) : error || !draft || !loaded ? (
        <InlineError message={t('loadFailed')} onRetry={() => setRetry((v) => v + 1)} />
      ) : (
        <>
          {!loaded.email_available && <p className="px-4 text-sm text-muted-foreground">{t('emailUnavailable')}</p>}
          {GROUPS.map((group) => {
            const prefs = draft.preferences.filter((p) => (group.key === 'workspace' ? !GROUPED.has(p.event) : group.events.includes(p.event)));
            if (prefs.length === 0) return null;
            const title = tr(`groups.${group.key}`);
            return (
              <div key={group.key} role="table" aria-label={title} className="@container overflow-hidden rounded-group border border-separator bg-grouped-surface">
                <div role="row" className="flex items-center gap-2 px-4 py-4 sm:gap-3">
                  <span role="columnheader" className="flex min-w-0 flex-1 items-center gap-3.5 text-base font-semibold text-foreground">
                    <span className="min-w-0 [overflow-wrap:anywhere]">{title}</span>
                  </span>
                  {columns.map((channel) => (
                    <span key={channel} role="columnheader" className="w-12 shrink-0 text-center text-xs font-medium text-muted-foreground sm:w-16">{columnLabel(channel)}</span>
                  ))}
                </div>
                {prefs.map((pref) => {
                  const label = events(`${pref.event}.label`);
                  const fixed = loaded.in_app_fixed?.includes(pref.event) === true;
                  return (
                    <div role="row" key={pref.event} className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-14 items-center gap-2 px-4 py-3 sm:gap-3')}>
                      <div role="cell" className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-foreground">{label}</p>
                        <p className="text-xs text-muted-foreground">{events(`${pref.event}.description`)}</p>
                        {fixed && <p id={`in-app-fixed-${pref.event}`} className="text-xs text-muted-foreground">{t('inAppAlways')}</p>}
                      </div>
                      {columns.map((channel) => (
                        <div role="cell" key={channel} className="flex w-12 shrink-0 justify-center sm:w-16">
                          <Switch
                            checked={pref[channel] || (fixed && channel === 'in_app')}
                            disabled={saving || (fixed && channel === 'in_app') || (channel === 'email' && !loaded.email_available && !pref.email)}
                            aria-describedby={fixed && channel === 'in_app' ? `in-app-fixed-${pref.event}` : undefined}
                            aria-label={channel === 'in_app' ? t('inAppFor', { event: label }) : channel === 'email' ? t('emailFor', { event: label }) : tr('pushFor', { event: label })}
                            onCheckedChange={(value) => toggle(pref.event, channel, value)}
                          />
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
            );
          })}
          {columns.includes('email') && <p className="-mt-3 px-4 text-footnote text-muted-foreground">{t('digestHint')}</p>}

          <SettingsGroup icon={Moon} title={tr('quietTitle')}>
              <SettingsSwitchRow title={tr('quietPause')} description={tr('quietPauseHint')}
                control={<Switch checked={draft.quiet.enabled} disabled={saving} aria-label={tr('quietTitle')} onCheckedChange={(enabled) => setQuiet({ enabled })} />} />
              {draft.quiet.enabled && (
                <>
                  <div className={cn(SETTINGS_ROW_HAIRLINE, 'grid min-h-11 grid-cols-1 gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-6')}>
                    <div>
                      <p className="text-sm font-medium text-foreground">{tr('quietBetween')}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">{tr('quietZone', { zone: browserZone() })}</p>
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <TimePicker label={tr('quietStart')} value={draft.quiet.start} onChange={(v) => setQuiet({ start: v })} disabled={saving} className="w-32" />
                        <span className="text-xs text-muted-foreground">{tr('and')}</span>
                        <TimePicker label={tr('quietEnd')} value={draft.quiet.end} onChange={(v) => setQuiet({ end: v })} disabled={saving} invalid={Boolean(quietErr)} className="w-32" />
                      </div>
                      {quietErr && <p id="quiet-error" role="alert" className="mt-1.5 text-xs text-destructive">{tr('sameTimes')}</p>}
                    </div>
                  </div>
                  <SettingsSwitchRow title={tr('quietMentions')} description={tr('quietMentionsHint')}
                    control={<Switch checked={draft.quiet.allow_mentions} disabled={saving} aria-label={tr('quietMentions')}
                      onCheckedChange={(allow_mentions) => setQuiet({ allow_mentions })} />} />
                </>
              )}
          </SettingsGroup>

          <PushPreviewGroup preview={loaded.preview} checked={draft.push_preview} saving={saving} policyBusy={policyBusy}
            onChange={(push_preview) => setDraft((d) => (d ? { ...d, push_preview } : d))} onForbid={(value) => void setForbidden(value)} />

          <MessageSoundSection sound={loaded.message_sound} />

          {loaded.instant_alerts && <InstantAlertsCard />}
          {loaded.failure_summary && <FailureSummaryCard />}

          <SettingsGroup icon={Monitor} title={tr('deviceTitle')}>
              <SettingsSwitchRow
                title={tr('thisBrowser')}
                description={
                  !loaded.push_available ? tr('pushUnavailable')
                    : !pushSupported() ? tr('pushUnsupported')
                    : thisBrowser ? tr('thisBrowserOn', { count: push?.devices ?? 1 }) : tr('thisBrowserOff')
                }
                control={loaded.push_available && pushSupported() ? (
                  thisBrowser ? (
                    <Button type="button" variant="outline" size="sm" disabled={pushBusy} onClick={() => void turnOffPush()}>
                      {pushBusy && <Loader2 className="size-3.5 animate-spin" />} {tr('turnOff')}
                    </Button>
                  ) : (
                    <Button type="button" variant="outline" size="sm" disabled={pushBusy} onClick={() => void turnOnPush()}>
                      {pushBusy && <Loader2 className="size-3.5 animate-spin" />} {tr('turnOn')}
                    </Button>
                  )
                ) : null}
              />
              <BrowserNotificationRows />
              <SettingsSwitchRow
                title={tr('tryIt')}
                description={tr('tryItHint')}
                control={
                  <Button type="button" variant="outline" size="sm" disabled={testing} onClick={() => void sendTest()}>
                    {testing ? <Loader2 className="size-3.5 animate-spin" /> : <BellRing className="size-3.5" />} {tr('sendTest')}
                  </Button>
                }
              />
          </SettingsGroup>
        </>
      )}
    </section>
  );
}
