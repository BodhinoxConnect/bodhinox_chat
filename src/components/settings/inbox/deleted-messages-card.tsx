'use client';

// Settings › Inbox (left-c): whether a WhatsApp message the customer deleted is erased (the default) or kept with a
// label (workspace_inbox_settings.keep_customer_deleted_messages through PUT /api/inbox/settings). Nothing at all
// renders until the server says WHATSAPP_MESSAGE_DELETE_ENABLED is on (message_delete_available). Every member can
// read it; only admins and owners save. The save re-reads the stored settings first and sends only this setting's
// change, so it never reverts another card's edit.
import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { authFetch } from '@/lib/auth/client';
import type { WorkspaceInboxSettings } from '@/lib/inbox/inbox-settings';
import { OTHER_CARD_INBOX_KEYS } from '@/types';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup } from '../settings-row';

type Answer = { settings: WorkspaceInboxSettings; message_delete_available?: boolean };

async function readSettings(): Promise<Answer> {
  const res = await authFetch('/api/inbox/settings', { cache: 'no-store' });
  if (!res.ok) throw new Error('load failed');
  return (await res.json()) as Answer;
}

/** The PUT body: the stored settings without the other inbox behaviour settings (kept as stored), plus this one. */
export function deletedMessagesBody(stored: WorkspaceInboxSettings, keep: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = { ...stored };
  for (const key of OTHER_CARD_INBOX_KEYS) delete body[key];
  return { ...body, keep_customer_deleted_messages: keep };
}

export function DeletedMessagesCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('inboxSettings.deletedMessages');
  const tCommon = useTranslations('inboxSettings');
  const [available, setAvailable] = useState(false);
  const [keep, setKeep] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    readSettings()
      .then((answer) => {
        if (!live) return;
        setKeep(answer.settings.keep_customer_deleted_messages === true);
        setAvailable(answer.message_delete_available === true);
      })
      // Whether the feature is on here is unknown, so the card stays hidden; the cards beside it show the error.
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  const save = async () => {
    setSaving(true);
    try {
      const { settings: stored } = await readSettings();
      const res = await authFetch('/api/inbox/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(deletedMessagesBody(stored, keep)),
      });
      if (!res.ok) throw new Error('save failed');
      setKeep(((await res.json()) as Answer).settings.keep_customer_deleted_messages === true);
      toast.success(t('saved'));
    } catch {
      toast.error(tCommon('error'));
    } finally {
      setSaving(false);
    }
  };

  if (!available) return null;

  return (
    <div id="deleted-messages" className="scroll-mt-4">
      <SettingsGroup
        title={t('title')}
        footer={canEdit ? t('description') : `${t('description')} ${tCommon('readOnly')}`}
        action={canEdit ? (
          <Button size="sm" className="min-h-11 sm:min-h-8" onClick={save} disabled={saving}>
            {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {t('save')}
          </Button>
        ) : undefined}
      >
        <RadioGroup
          className="gap-0"
          value={keep ? 'keep' : 'erase'}
          onValueChange={(value) => setKeep(value === 'keep')}
          disabled={!canEdit || saving}
          aria-label={t('title')}
        >
          {(['erase', 'keep'] as const).map((value) => (
            <Label key={value} className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 cursor-pointer items-center gap-3 px-4 py-3 text-sm font-normal has-disabled:cursor-default')}>
              <span className="min-w-0 flex-1">{t(value)}</span>
              <RadioGroupItem value={value} />
            </Label>
          ))}
        </RadioGroup>
      </SettingsGroup>
    </div>
  );
}
