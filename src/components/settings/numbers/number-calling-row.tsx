'use client';

// v2.0-a: the "WhatsApp calls" line under a connected number in Settings → WhatsApp numbers. Renders
// nothing unless the build switch NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED is "true". Loads its own small
// GET (the numbers list itself is unchanged); admins with calls.settings can turn calling on or off and
// press Check after an unclear or failed change.

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import type { WorkingHours } from '@/lib/inbox/working-hours';
import { callHoursPublicEnabled, callingOutboundPublicEnabled, callingPublicEnabled } from '@/lib/whatsapp/calling/flag';
import { compactHours, WeeklyHoursEditor } from '@/components/appointments/hours-editor';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import type { WhatsAppNumberDto } from './use-whatsapp-numbers';

type CallHoursMode = 'always' | 'workspace' | 'custom';

export interface CallingView {
  enabled: boolean;
  state: 'idle' | 'dispatching' | 'applied' | 'failed' | 'uncertain';
  meta_status: 'ENABLED' | 'DISABLED' | null;
  eligible: boolean;
  reason: null | 'coexistence' | 'disconnected';
  last_error_code: number | null;
  last_synced_at: string | null;
  /** v2.0-c: only while outbound calling is on. */
  auto_permission_request?: boolean;
  permission_template_name?: string | null;
  permission_template_language?: string | null;
  /** left-a: only while calling hours are on. */
  call_hours?: { mode: CallHoursMode; week: WorkingHours };
  missed_call?: {
    enabled: boolean; text: string | null; template_name: string | null; template_language: string | null; template_usable: boolean;
  };
}

interface Props {
  number: Pick<WhatsAppNumberDto, 'id' | 'status' | 'removed'>;
  canEdit: boolean;
  onChanged?: () => void;
}

export function NumberCallingRow(props: Props) {
  if (!callingPublicEnabled() || props.number.removed || props.number.status !== 'connected') return null;
  return <CallingRow {...props} />;
}

function CallingRow({ number, canEdit, onChanged }: Props) {
  const t = useTranslations('whatsappNumbers.calling');
  const confirm = useConfirm();
  const [view, setView] = useState<CallingView | null>(null);
  const [busy, setBusy] = useState(false);
  const url = `/api/whatsapp/numbers/${encodeURIComponent(number.id)}/calling`;

  const load = useCallback(async () => {
    const response = await authFetch(url, { cache: 'no-store' }).catch(() => null);
    if (!response?.ok) return;
    const data = (await response.json().catch(() => null)) as { calling?: CallingView } | null;
    if (data?.calling) setView(data.calling);
  }, [url]);

  useEffect(() => { void load(); }, [load]);

  async function send(method: 'PUT' | 'POST', body?: { enabled: boolean }) {
    setBusy(true);
    try {
      const response = await authFetch(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = (await response.json().catch(() => null)) as { calling?: CallingView; error?: string } | null;
      if (!response.ok) {
        toast.error(data?.error || t('saveFailed'));
        await load();
        return;
      }
      if (data?.calling) setView(data.calling);
      toast.success(t('saved'));
      onChanged?.();
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function toggle(next: boolean) {
    if (next && !(await confirm({ title: t('confirmTitle'), body: t('confirmBody'), confirmLabel: t('on') }))) return;
    await send('PUT', { enabled: next });
  }

  if (!view) return null;
  return (
    <>
      <CallingRowView view={view} canEdit={canEdit} busy={busy} onToggle={(next) => void toggle(next)} onCheck={() => void send('POST')} />
      {showPermissionSettings(view) && <PermissionSettings key={`${view.permission_template_name}-${view.auto_permission_request}`} url={`${url}/permissions`} view={view} canEdit={canEdit} onSaved={setView} />}
      {showCallHoursSettings(view) && (
        <CallHoursSettings key={JSON.stringify([view.call_hours, view.missed_call])} url={`${url}/hours`} view={view} canEdit={canEdit} onSaved={setView} />
      )}
    </>
  );
}

/** The line itself, from a loaded state (no fetching). */
export function CallingRowView({ view, canEdit, busy, onToggle, onCheck }: {
  view: CallingView; canEdit: boolean; busy: boolean; onToggle: (next: boolean) => void; onCheck: () => void;
}) {
  const t = useTranslations('whatsappNumbers.calling');
  const unsure = view.state === 'uncertain' || view.state === 'dispatching';
  const chip = unsure ? t('uncertain') : view.state === 'failed' ? t('failed') : view.enabled ? t('on') : t('off');
  const warn = unsure || view.state === 'failed';

  return (
    // One settings row: the name (and a note) on the left; the state, Check and the switch on the right.
    <div data-testid="whatsapp-number-calling" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2.5">
      <div className="min-w-0 flex-[1_1_12rem]">
        <p className="text-sm text-foreground">{t('label')}</p>
        {view.reason === 'coexistence' && <p className="text-muted-foreground text-xs">{t('coexistenceHint')}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <span
          data-testid="whatsapp-number-calling-status"
          className={warn ? 'text-xs text-amber-600 dark:text-amber-400' : 'text-muted-foreground text-xs'}
        >
          {chip}
        </span>
        {canEdit && (view.state === 'uncertain' || view.state === 'failed') && (
          <Button size="sm" variant="outline" className="h-7" disabled={busy} onClick={onCheck}>
            {t('check')}
          </Button>
        )}
        <Switch
          aria-label={t('label')}
          checked={view.enabled}
          disabled={!canEdit || busy || !view.eligible}
          onCheckedChange={onToggle}
        />
      </div>
    </div>
  );
}

/** v2.0-c: the call permission settings show while outbound calling is on and calling is on for the number. */
export function showPermissionSettings(view: CallingView): boolean {
  return callingOutboundPublicEnabled() && view.enabled && view.auto_permission_request !== undefined;
}

/** Ask for permission after a missed call, and the approved template used when the 24-hour window is closed. */
export function PermissionSettings({ url, view, canEdit, onSaved }: {
  url: string; view: CallingView; canEdit: boolean; onSaved: (view: CallingView) => void;
}) {
  const t = useTranslations('Calls.permission.settings');
  const [auto, setAuto] = useState(view.auto_permission_request ?? false);
  const [name, setName] = useState(view.permission_template_name ?? '');
  const [language, setLanguage] = useState(view.permission_template_language ?? '');
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    const response = await authFetch(url, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ auto_request: auto, template_name: name.trim() || null, template_language: language.trim() || null }),
    }).catch(() => null);
    const data = (await response?.json().catch(() => null)) as { calling?: CallingView; code?: string } | null | undefined;
    setBusy(false);
    if (response?.ok && data?.calling) {
      toast.success(t('saved'));
      onSaved(data.calling);
    } else toast.error(t(data?.code === 'invalid_template' ? 'invalidTemplate' : 'saveFailed'));
  }

  return (
    <div data-testid="whatsapp-number-call-permission" className="text-muted-foreground space-y-2 py-2.5 text-xs">
      <label className="flex items-center gap-2">
        <Switch aria-label={t('auto')} checked={auto} disabled={!canEdit || busy} onCheckedChange={setAuto} />
        <span className="text-foreground">{t('auto')}</span>
      </label>
      <div className="flex flex-wrap items-end gap-2">
        <label className="space-y-1">
          <span className="block">{t('templateName')}</span>
          <Input value={name} onChange={(e) => setName(e.target.value)} disabled={!canEdit || busy} maxLength={512} className="h-8 w-52" />
        </label>
        <label className="space-y-1">
          <span className="block">{t('templateLanguage')}</span>
          <Input value={language} onChange={(e) => setLanguage(e.target.value)} disabled={!canEdit || busy} maxLength={10} placeholder="en_US" className="h-8 w-24" />
        </label>
        {canEdit && <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void save()}>{t('save')}</Button>}
      </div>
      <p>{t('templateHint')}</p>
    </div>
  );
}

/** left-a: calling hours show while they are switched on and calling is on for the number. */
export function showCallHoursSettings(view: CallingView): boolean {
  return callHoursPublicEnabled() && view.enabled && view.call_hours !== undefined;
}

const MISSED_CALL_TEXT_MAX = 1024;
const CALL_HOURS_ERRORS: Record<string, string> = {
  invalid_hours: 'invalidHours', invalid_template: 'invalidTemplate', missed_call_empty: 'missedCallEmpty',
};

/** When the number takes calls, and the one message sent after a missed call. */
export function CallHoursSettings({ url, view, canEdit, onSaved }: {
  url: string; view: CallingView; canEdit: boolean; onSaved: (view: CallingView) => void;
}) {
  const t = useTranslations('whatsappNumbers.callHours');
  const [mode, setMode] = useState<CallHoursMode>(view.call_hours?.mode ?? 'always');
  const [week, setWeek] = useState<WorkingHours>(view.call_hours?.week ?? {});
  const [enabled, setEnabled] = useState(view.missed_call?.enabled ?? false);
  const [text, setText] = useState(view.missed_call?.text ?? '');
  const [name, setName] = useState(view.missed_call?.template_name ?? '');
  const [language, setLanguage] = useState(view.missed_call?.template_language ?? '');
  const [busy, setBusy] = useState(false);
  const locked = !canEdit || busy;
  const modes: Record<CallHoursMode, string> = { always: t('modeAlways'), workspace: t('modeWorkspace'), custom: t('modeCustom') };

  async function save() {
    setBusy(true);
    const response = await authFetch(url, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode, week: mode === 'custom' ? compactHours(week) : null,
        missed_call: { enabled, text: text.trim() || null, template_name: name.trim() || null, template_language: language.trim() || null },
      }),
    }).catch(() => null);
    const data = (await response?.json().catch(() => null)) as { calling?: CallingView; code?: string } | null | undefined;
    setBusy(false);
    if (response?.ok && data?.calling) {
      toast.success(t('saved'));
      onSaved(data.calling);
    } else toast.error(t(CALL_HOURS_ERRORS[data?.code ?? ''] ?? 'saveFailed'));
  }

  return (
    <div data-testid="whatsapp-number-call-hours" className="text-muted-foreground mt-2 space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-foreground">{t('title')}</span>
        <Select value={mode} disabled={locked} onValueChange={(value) => { if (value) setMode(value as CallHoursMode); }}>
          <SelectTrigger aria-label={t('title')} className="h-8 w-56 text-xs">
            <SelectValue>{modes[mode]}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {(Object.keys(modes) as CallHoursMode[]).map((key) => <SelectItem key={key} value={key}>{modes[key]}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      {mode === 'custom' && <WeeklyHoursEditor hours={week} onChange={setWeek} disabled={locked} />}
      {mode !== 'always' && <p>{t('declineHint')}</p>}
      <label className="flex items-center gap-2">
        <Switch aria-label={t('missedSwitch')} checked={enabled} disabled={locked} onCheckedChange={setEnabled} />
        <span className="text-foreground">{t('missedSwitch')}</span>
      </label>
      {enabled && (
        <>
          <label className="block space-y-1">
            <span className="flex justify-between gap-2">
              <span>{t('messageLabel')}</span>
              <span className="tabular-nums">{text.length}/{MISSED_CALL_TEXT_MAX}</span>
            </span>
            <Textarea value={text} onChange={(e) => setText(e.target.value)} disabled={locked} maxLength={MISSED_CALL_TEXT_MAX} rows={3} placeholder={t('messagePlaceholder')} />
          </label>
          <p>{t('messageHint')}</p>
          <div className="flex flex-wrap items-end gap-2">
            <label className="space-y-1">
              <span className="block">{t('templateName')}</span>
              <Input value={name} onChange={(e) => setName(e.target.value)} disabled={locked} maxLength={512} className="h-8 w-52" />
            </label>
            <label className="space-y-1">
              <span className="block">{t('templateLanguage')}</span>
              <Input value={language} onChange={(e) => setLanguage(e.target.value)} disabled={locked} maxLength={10} placeholder="en_US" className="h-8 w-24" />
            </label>
          </div>
          <p>{t('templateHint')}</p>
          {view.missed_call?.template_name && !view.missed_call.template_usable && (
            <p role="alert" className="text-amber-600 dark:text-amber-400">{t('templateUnusable')}</p>
          )}
        </>
      )}
      {canEdit && <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void save()}>{t('save')}</Button>}
    </div>
  );
}
