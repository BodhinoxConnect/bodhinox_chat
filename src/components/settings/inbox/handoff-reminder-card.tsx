'use client';

// Settings › Inbox (v1.1-d): when the AI hands a chat to the team and nobody is
// assigned, the team is told at once (notification 'handoff_unassigned') and
// reminded once after this many minutes if nobody takes it
// (workspace_inbox_settings.handoff_reminder_minutes through PUT /api/inbox/settings;
// 0 = off, default 15). Every member can read it; only admins and owners save.
// The save re-reads the stored settings first and sends only this setting's
// change, so it never reverts another card's edit.
import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { authFetch } from '@/lib/auth/client';
import type { WorkspaceInboxSettings } from '@/lib/inbox/inbox-settings';
import { DEFAULT_INBOX_BEHAVIOUR, OTHER_CARD_INBOX_KEYS } from '@/types';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup, SettingsRow } from '../settings-row';

/** The choices offered (0 = off); a stored value outside the list is added to it. */
export const HANDOFF_REMINDER_CHOICES = [0, 5, 10, 15, 30, 60] as const;

async function readSettings(): Promise<WorkspaceInboxSettings> {
  const res = await authFetch('/api/inbox/settings', { cache: 'no-store' });
  if (!res.ok) throw new Error('load failed');
  return ((await res.json()) as { settings: WorkspaceInboxSettings }).settings;
}

/** The PUT body: the stored settings without the other inbox behaviour settings (kept as stored), plus this one. */
export function handoffReminderBody(stored: WorkspaceInboxSettings, minutes: number): Record<string, unknown> {
  const body: Record<string, unknown> = { ...stored };
  for (const key of OTHER_CARD_INBOX_KEYS) delete body[key];
  return { ...body, handoff_reminder_minutes: minutes };
}

export function HandoffReminderCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('inboxSettings.handoffReminder');
  const tCommon = useTranslations('inboxSettings');
  const [minutes, setMinutes] = useState<number>(DEFAULT_INBOX_BEHAVIOUR.handoff_reminder_minutes);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    readSettings()
      .then((settings) => {
        if (live) setMinutes(settings.handoff_reminder_minutes ?? DEFAULT_INBOX_BEHAVIOUR.handoff_reminder_minutes);
      })
      .catch(() => { if (live) setFailed(true); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, []);

  const label = (value: number) => (value === 0 ? t('off') : t('minutes', { count: value }));
  const options: number[] = [...HANDOFF_REMINDER_CHOICES];
  if (!options.includes(minutes)) options.push(minutes);

  const save = async () => {
    setSaving(true);
    try {
      const stored = await readSettings();
      const res = await authFetch('/api/inbox/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(handoffReminderBody(stored, minutes)),
      });
      if (!res.ok) throw new Error('save failed');
      const json = (await res.json()) as { settings: WorkspaceInboxSettings };
      setMinutes(json.settings.handoff_reminder_minutes ?? DEFAULT_INBOX_BEHAVIOUR.handoff_reminder_minutes);
      toast.success(t('saved'));
    } catch {
      toast.error(tCommon('error'));
    } finally {
      setSaving(false);
    }
  };

  const ready = !loading && !failed;

  return (
    <SettingsGroup
      title={t('title')}
      footer={ready && !canEdit ? `${t('description')} ${tCommon('readOnly')}` : t('description')}
      action={ready && canEdit ? (
        <Button size="sm" className="min-h-11 sm:min-h-8" onClick={save} disabled={saving}>
          {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}
          {t('save')}
        </Button>
      ) : undefined}
    >
        {loading ? (
          <div className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 items-center gap-4 px-4 py-3')} role="status" aria-label={tCommon('loading')}>
            <div className="h-4 flex-1 animate-pulse rounded bg-muted motion-reduce:animate-none" />
            <div className="h-9 w-40 animate-pulse rounded-md bg-muted motion-reduce:animate-none" />
          </div>
        ) : failed ? (
          <div className={cn(SETTINGS_ROW_HAIRLINE, 'px-4 py-3')}><p className="text-destructive text-sm" role="alert">{tCommon('error')}</p></div>
        ) : (
          <SettingsRow label={t('label')} htmlFor="handoff-reminder-minutes">
            <Select value={String(minutes)} disabled={!canEdit || saving}
              onValueChange={(value) => { if (value !== null) setMinutes(Number(value)); }}>
              <SelectTrigger id="handoff-reminder-minutes" className="w-full">
                <SelectValue>{label(minutes)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {options.map((value) => (
                  <SelectItem key={value} value={String(value)}>{label(value)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsRow>
        )}
    </SettingsGroup>
  );
}
