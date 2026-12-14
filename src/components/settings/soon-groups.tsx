'use client';

// ManyChat has these settings and we do not (yet): each is a row with a disabled button and a "Soon"
// chip, grouped under the page that would hold it. No new pages; the real controls arrive with their backend.

import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { SettingsChip } from './settings-chip';
import { SettingsGroup, SettingsRow } from './settings-row';

/** One not-yet-built setting: title, hint, a disabled button and the Soon chip. */
export function SoonRow({ title, hint, action }: { title: string; hint: string; action: string }) {
  const t = useTranslations('SettingsRedesign.soon');
  return (
    <SettingsRow label={title} hint={hint}>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" className="min-h-11 sm:min-h-8" disabled>{action}</Button>
        <SettingsChip>{t('chip')}</SettingsChip>
      </div>
    </SettingsRow>
  );
}

/** The rows of each group (their texts are SettingsRedesign.soon.<group>.<row>.title|hint|action). */
const GROUPS = {
  billing: ['wallet', 'autorefill', 'invoices', 'history', 'paymentMethod'],
  inbox: ['start', 'closeAll', 'sound'],
  notifications: ['telegram', 'phone'],
  channels: ['messenger', 'tiktok', 'sms', 'email', 'telegram'],
  instagram: ['defaultReply', 'mainMenu', 'starters', 'storyMention'],
  whatsapp: ['username', 'defaultReply', 'optOut'],
  display: ['subscribedOnly'],
} as const;

export type SoonGroupId = keyof typeof GROUPS;

export function SoonGroup({ id }: { id: SoonGroupId }) {
  const t = useTranslations('SettingsRedesign.soon');
  return (
    <SettingsGroup title={t(`${id}.title`)} className="mt-8">
      {GROUPS[id].map((row) => (
        <SoonRow key={row} title={t(`${id}.${row}.title`)} hint={t(`${id}.${row}.hint`)} action={t(`${id}.${row}.action`)} />
      ))}
    </SettingsGroup>
  );
}
