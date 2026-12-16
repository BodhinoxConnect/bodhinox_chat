'use client';

// Instagram › Comments: one account's automation settings (igp-a), a grouped list inside the account's section.
// One switch: ignore replies under comments. Members see it read-only. Rendered only while
// INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED is on (status.threadReplySettingsEnabled).

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { instagramCall, jsonInit } from '@/components/instagram/comment-rules-editor';
import { GroupedList } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { Label } from '@/components/ui/label';
import { PageLoading } from '@/components/ui/page-loading';
import { Switch } from '@/components/ui/switch';

export interface AutomationSettings { ignoreThreadReplies: boolean }

const settingsUrl = (accountId: string) => `/api/instagram/accounts/${accountId}/settings`;

/** Shows the new value at once, saves it, and puts the old one back when the save fails. Returns whether it was saved. */
export async function saveIgnoreReplies(accountId: string, next: boolean, show: (value: AutomationSettings) => void): Promise<boolean> {
  show({ ignoreThreadReplies: next });
  try {
    const { ok, json } = await instagramCall(settingsUrl(accountId), jsonInit('PATCH', { ignore_thread_replies: next }));
    if (!ok) throw new Error('save');
    show((json as unknown as { settings: AutomationSettings }).settings);
    return true;
  } catch {
    show({ ignoreThreadReplies: !next });
    return false;
  }
}

/** One flip of the switch: save, then say how it went. `setSaving(false)` always runs, so the switch never stays disabled. */
export async function toggleIgnoreReplies(accountId: string, next: boolean, ui: {
  show: (value: AutomationSettings) => void;
  setSaving: (saving: boolean) => void;
  savedText: string;
  failedText: string;
}): Promise<void> {
  ui.setSaving(true);
  try {
    if (await saveIgnoreReplies(accountId, next, ui.show)) toast.success(ui.savedText);
    else toast.error(ui.failedText);
  } finally {
    ui.setSaving(false);
  }
}

/** The switches themselves, once loaded. */
export function AutomationSettingsList({ accountId, settings, disabled, onToggle }: {
  accountId: string;
  settings: AutomationSettings;
  disabled: boolean;
  onToggle: (next: boolean) => void;
}) {
  const t = useTranslations('Instagram.automationSettings');
  const id = `ignore-replies-${accountId}`;
  return (
    <GroupedList header={t('title')}>
      <div className="space-y-1 px-4 py-2 text-sm">
        <div className="flex min-h-11 items-center justify-between gap-3">
          <Label htmlFor={id} className="font-normal">{t('ignoreReplies')}</Label>
          <Switch id={id} aria-describedby={`${id}-help`} checked={settings.ignoreThreadReplies} disabled={disabled} onCheckedChange={onToggle} />
        </div>
        <p id={`${id}-help`} className="text-muted-foreground text-xs">{t('ignoreRepliesHelp')}</p>
      </div>
    </GroupedList>
  );
}

export function AutomationSettingsCard({ accountId, canEdit }: { accountId: string; canEdit: boolean }) {
  const t = useTranslations('Instagram.automationSettings');
  const [settings, setSettings] = useState<AutomationSettings | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const { ok, json } = await instagramCall(settingsUrl(accountId));
      if (!ok) throw new Error('load');
      setSettings((json as unknown as { settings: AutomationSettings }).settings);
    } catch {
      setFailed(true);
    }
  }, [accountId]);

  useEffect(() => { void load(); }, [load]);

  const toggle = async (next: boolean) => {
    if (saving) return;
    await toggleIgnoreReplies(accountId, next, { show: setSettings, setSaving, savedText: t('saved'), failedText: t('saveFailed') });
  };

  return (
    <div data-support-area="instagram.comments.settings">
      {failed ? <InlineError message={t('loadFailed')} onRetry={() => void load()} />
        : !settings ? <PageLoading rows={1} />
          : <AutomationSettingsList accountId={accountId} settings={settings} disabled={!canEdit || saving} onToggle={(next) => void toggle(next)} />}
    </div>
  );
}
