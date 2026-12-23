'use client';

// Settings › Inbox (v1.3-q): whether WhatsApp customers see blue ticks when the team opens or marks
// their chat as read (workspace_inbox_settings.send_read_receipts through PUT /api/inbox/settings;
// off by default). Nothing at all renders until the server says READ_RECEIPTS_ENABLED is on
// (read_receipts_available). Every member can read it; only admins and owners save. The save re-reads
// the stored settings first and sends only this setting's change, so it never reverts another card's edit.
import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import type { WorkspaceInboxSettings } from '@/lib/inbox/inbox-settings';
import { OTHER_CARD_INBOX_KEYS } from '@/types';
import { SettingsGroup, SettingsRow } from '../settings-row';

type Answer = { settings: WorkspaceInboxSettings; read_receipts_available?: boolean };

async function readSettings(): Promise<Answer> {
  const res = await authFetch('/api/inbox/settings', { cache: 'no-store' });
  if (!res.ok) throw new Error('load failed');
  return (await res.json()) as Answer;
}

/** The PUT body: the stored settings without the other inbox behaviour settings (kept as stored), plus this one. */
export function readReceiptsBody(stored: WorkspaceInboxSettings, on: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = { ...stored };
  for (const key of OTHER_CARD_INBOX_KEYS) delete body[key];
  return { ...body, send_read_receipts: on };
}

export function ReadReceiptsCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('inboxSettings.readReceipts');
  const tCommon = useTranslations('inboxSettings');
  const [available, setAvailable] = useState(false);
  const [on, setOn] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    readSettings()
      .then((answer) => {
        if (!live) return;
        setOn(answer.settings.send_read_receipts === true);
        setAvailable(answer.read_receipts_available === true);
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
        body: JSON.stringify(readReceiptsBody(stored, on)),
      });
      if (!res.ok) throw new Error('save failed');
      setOn(((await res.json()) as Answer).settings.send_read_receipts === true);
      toast.success(t('saved'));
    } catch {
      toast.error(tCommon('error'));
    } finally {
      setSaving(false);
    }
  };

  if (!available) return null;

  return (
    <div id="read-receipts" className="scroll-mt-4">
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
        <SettingsRow label={t('label')} htmlFor="send-read-receipts">
          <Switch id="send-read-receipts" checked={on} onCheckedChange={setOn} disabled={!canEdit || saving} />
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}
