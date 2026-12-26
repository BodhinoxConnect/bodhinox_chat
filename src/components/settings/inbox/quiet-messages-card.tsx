'use client';

// Settings › Chat assignment (A04, 224): the Instagram messages without words that open no chat. Nothing renders until the
// server says INBOX_RULES_ENABLED is on (inbox_rules_available). Every member can read it; only admins and owners save.
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Switch } from '@/components/ui/switch';
import { QUIET_MESSAGE_KINDS, type QuietMessageKind } from '@/lib/inbox/inbox-rules-contract';
import { SettingsGroup, SettingsSwitchRow } from '../settings-row';
import { readInboxSettings, saveInboxSetting } from './save-inbox-setting';

/** The stored kinds with one of them turned on or off. */
export const withQuietKind = (stored: readonly QuietMessageKind[] | undefined, kind: QuietMessageKind, on: boolean): QuietMessageKind[] =>
  QUIET_MESSAGE_KINDS.filter((k) => (k === kind ? on : stored?.includes(k)));

export function QuietMessagesView({ kinds, canEdit, saving, onChange }: {
  kinds: readonly QuietMessageKind[]; canEdit: boolean; saving: boolean; onChange: (kind: QuietMessageKind, on: boolean) => void;
}) {
  const t = useTranslations('inboxSettings.quietMessages');
  const tCommon = useTranslations('inboxSettings');
  // The inbox's own name of the view, so the text always matches it.
  const tList = useTranslations('Inbox.conversationList');
  return (
    <div id="quiet-messages" className="scroll-mt-4">
      <SettingsGroup title={t('title')} footer={canEdit ? undefined : tCommon('readOnly')}>
        <p className="px-4 py-3 text-xs text-muted-foreground">{t('description', { closed: tList('filterClosed') })}</p>
        {QUIET_MESSAGE_KINDS.map((kind) => (
          <SettingsSwitchRow key={kind} title={<label htmlFor={`quiet-${kind}`}>{t(kind)}</label>} control={
            <Switch id={`quiet-${kind}`} checked={kinds.includes(kind)} disabled={!canEdit || saving} onCheckedChange={(on) => onChange(kind, on)} />
          } />
        ))}
      </SettingsGroup>
    </div>
  );
}

export function QuietMessagesCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('inboxSettings.quietMessages');
  const tCommon = useTranslations('inboxSettings');
  const [kinds, setKinds] = useState<readonly QuietMessageKind[] | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    readInboxSettings()
      .then((answer) => { if (live && answer.inbox_rules_available === true) setKinds(answer.settings.instagram_quiet_messages ?? []); })
      // Whether the feature is on here is unknown, so the card stays hidden; the cards beside it show the error.
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  const change = async (kind: QuietMessageKind, on: boolean) => {
    setSaving(true);
    try {
      const saved = await saveInboxSetting((stored) => ({ instagram_quiet_messages: withQuietKind(stored.instagram_quiet_messages, kind, on) }));
      setKinds(saved.instagram_quiet_messages ?? []);
      toast.success(t('saved'));
    } catch {
      toast.error(tCommon('error'));
    } finally {
      setSaving(false);
    }
  };

  return kinds && <QuietMessagesView kinds={kinds} canEdit={canEdit} saving={saving} onChange={(kind, on) => void change(kind, on)} />;
}
