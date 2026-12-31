'use client';

/**
 * Settings › Channels, ManyChat's way: one rail entry per channel with its full page (WhatsApp
 * numbers, embedded signup, green-tick checklist and business profile; the Instagram account).
 * Each page starts with its own "Use WhatsApp" / "Use Instagram" switch (ChannelEnableRow), so a
 * switched-off channel is switched back on from its page. Each keeps its URL (?tab=whatsapp,
 * ?tab=instagram; the old ?tab=channels opens WhatsApp). While the channel is on, the page ends
 * with its STOP/START keywords, then shortcuts to its automations, templates and contact fields.
 */
import { useAuth } from '@/hooks/use-auth';
import { ChannelShortcuts } from './channel-shortcuts';
import { useChannelEnabled } from './channel-enable-row';
import { ConsentKeywordsCard } from './consent-keywords-card';
import { InstagramCard } from './instagram-card';
import { WhatsAppConfig } from './whatsapp-config';
import { MessengerSection } from './messenger/messenger-section';
import { WebchatSection } from './webchat/webchat-section';

type ChannelTab = 'whatsapp' | 'instagram' | 'webchat' | 'messenger';

export function ChannelsSection({ active }: { active: ChannelTab }) {
  const { accountId } = useAuth();
  // V1.2 website chat (WEBCHAT_ENABLED): its own page, without the WhatsApp/Instagram switch, keywords or shortcuts.
  if (active === 'webchat') return <div data-support-area="settings.channels"><WebchatSection key={accountId} /></div>;
  // v2.3-f Messenger (MESSENGER_ENABLED): the same.
  if (active === 'messenger') return <div data-support-area="settings.channels"><MessengerSection key={accountId} /></div>;
  return <MessagingChannel active={active} accountId={accountId} />;
}

function MessagingChannel({ active, accountId }: { active: 'whatsapp' | 'instagram'; accountId: string | null | undefined }) {
  // A switched-off channel's page is only its switch: no keywords or shortcuts for a channel not in use.
  const enabled = useChannelEnabled(active) === true;
  return (
    <div data-support-area="settings.channels">
      {active === 'whatsapp' ? <WhatsAppConfig /> : <InstagramCard key={accountId} />}
      {/* WhatsApp shows its keywords among its own settings rows. */}
      {enabled && active === 'instagram' && <ConsentKeywordsCard key={`${accountId}-${active}`} channel={active} />}
      {enabled && <ChannelShortcuts channel={active} />}
    </div>
  );
}
