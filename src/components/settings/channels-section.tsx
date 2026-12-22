'use client';

/**
 * Settings › Channels as one section (the prototype's layout): Overview, where
 * each channel is turned on or off, then one tab per channel the workspace
 * uses with its full connection page (WhatsApp numbers, embedded signup,
 * green-tick checklist and business profile; the Instagram account). Each tab
 * keeps its old URL (?tab=whatsapp, ?tab=instagram). A channel's page ends
 * with its STOP/START keywords, then shortcuts to its automations, templates
 * and contact fields.
 */
import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { ChannelShortcuts } from './channel-shortcuts';
import { ChannelsCard } from './channels-card';
import { ConsentKeywordsCard } from './consent-keywords-card';
import { SendGuardCard } from './send-guard-card';
import { InstagramCard } from './instagram-card';
import { SectionTabsBar } from './section-tabs-bar';
import { WhatsAppConfig } from './whatsapp-config';
import { WebchatSection } from './webchat/webchat-section';
import type { SettingsSection } from './settings-sections';

type ChannelTab = 'channels' | 'whatsapp' | 'instagram' | 'webchat';

export function ChannelsSection({ active, hidden, onSelect }: {
  active: ChannelTab;
  hidden: ReadonlySet<SettingsSection>;
  onSelect: (section: ChannelTab) => void;
}) {
  const t = useTranslations('SettingsRedesign.channels');
  const { accountId } = useAuth();
  const tabs = ([
    { id: 'channels', label: t('overview') },
    { id: 'whatsapp', label: t('whatsapp') },
    { id: 'instagram', label: t('instagram') },
    // V1.2 website chat: hidden unless WEBCHAT_ENABLED and the channel state carries it.
    { id: 'webchat', label: t('webchat') },
  ] as { id: ChannelTab; label: string }[]).filter((tab) => tab.id === 'channels' || !hidden.has(tab.id));
  return (
    <div data-support-area="settings.channels">
      {tabs.length > 1 && <SectionTabsBar label={t('tabs')} tabs={tabs} active={active} onSelect={onSelect} idPrefix="channels-tab" />}
      <div role="tabpanel" aria-labelledby={`channels-tab-${active}`}>
        {active === 'whatsapp' ? <WhatsAppConfig /> : active === 'instagram' ? <InstagramCard key={accountId} />
          : active === 'webchat' ? <WebchatSection key={accountId} /> : <ChannelsCard key={accountId} />}
        {(active === 'whatsapp' || active === 'instagram') && <ConsentKeywordsCard key={`${accountId}-${active}`} channel={active} />}
        {active === 'whatsapp' && <SendGuardCard key={accountId} />}
        {(active === 'whatsapp' || active === 'instagram') && <ChannelShortcuts channel={active} />}
      </div>
    </div>
  );
}
