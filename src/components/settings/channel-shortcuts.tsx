'use client';

/**
 * The end of a channel's Settings page: one tap to the places that channel is
 * shaped (its automations, templates or Instagram basics, quick replies and
 * the fields a contact carries), so the connection page is not a dead end.
 */
import type { ComponentType } from 'react';
import { useTranslations } from 'next-intl';
import { FileText, MessageSquareReply, MessagesSquare, Sparkle, Tags, Workflow, Zap } from 'lucide-react';

import { GroupedListRow } from '@/components/ui/grouped-list';
import { channelPath } from '@/lib/channels/routes';
import type { Channel } from '@/types';
import { SettingsGroup } from './settings-row';

type Shortcut = { id: string; href: string; icon: ComponentType<{ className?: string }>; label: (t: Labels) => string };
type Labels = { nav: (key: string) => string; section: (key: string) => string };

// Custom fields live in Contacts (Settings no longer has a Fields & tags page).
const FIELDS: Shortcut = { id: 'fields', href: '/contacts/fields', icon: Tags, label: (t) => t.nav('customFields') };

/** Each channel's shortcuts, in order (pure data: the links the page shows). */
export const CHANNEL_SHORTCUTS: Record<Channel, readonly Shortcut[]> = {
  whatsapp: [
    { id: 'automations', href: channelPath('whatsapp', 'automations'), icon: Workflow, label: (t) => t.nav('automations') },
    { id: 'templates', href: channelPath('whatsapp', 'templates'), icon: FileText, label: (t) => t.nav('templates') },
    { id: 'quick-replies', href: '/settings?tab=quick-replies', icon: Zap, label: (t) => t.section('quick-replies') },
    FIELDS,
  ],
  instagram: [
    { id: 'basics', href: channelPath('instagram', 'basics'), icon: Sparkle, label: (t) => t.nav('basics') },
    { id: 'default-reply', href: channelPath('instagram', 'defaultReply'), icon: MessageSquareReply, label: (t) => t.nav('defaultReply') },
    { id: 'conversation-starters', href: channelPath('instagram', 'conversationStarters'), icon: MessagesSquare, label: (t) => t.nav('conversationStarters') },
    FIELDS,
  ],
};

export function ChannelShortcuts({ channel }: { channel: Channel }) {
  const t = useTranslations('SettingsRedesign.channels');
  const nav = useTranslations('Sidebar');
  const section = useTranslations('Settings.sections');
  const labels: Labels = { nav: (key) => nav(key as 'automations'), section: (key) => section(key as 'fields') };
  return (
    <SettingsGroup className="mt-10" title={t('shortcuts')}>
      {CHANNEL_SHORTCUTS[channel].map(({ id, href, icon: Icon, label }) => (
        <GroupedListRow key={id} href={href} title={label(labels)}
          leading={<span className="flex size-7 items-center justify-center rounded-[8px] bg-muted text-muted-foreground" aria-hidden><Icon className="size-4" /></span>} />
      ))}
    </SettingsGroup>
  );
}
