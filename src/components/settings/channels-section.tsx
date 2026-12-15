'use client';

/**
 * Settings › Channels, ManyChat's way: "All channels", where each channel is turned on or off, and one
 * rail entry per channel the workspace uses with its full connection page (WhatsApp numbers,
 * embedded signup, green-tick checklist and business profile; the Instagram account). Each keeps
 * its URL (?tab=whatsapp, ?tab=instagram). A channel's page ends
 * with its STOP/START keywords, then shortcuts to its automations, templates
 * and contact fields.
 */
import { useAuth } from '@/hooks/use-auth';
import { ChannelShortcuts } from './channel-shortcuts';
import { ChannelsCard } from './channels-card';
import { ConsentKeywordsCard } from './consent-keywords-card';
import { InstagramCard } from './instagram-card';
import { WhatsAppConfig } from './whatsapp-config';

type ChannelTab = 'channels' | 'whatsapp' | 'instagram';

export function ChannelsSection({ active }: { active: ChannelTab }) {
  const { accountId } = useAuth();
  return (
    <div>
      {active === 'whatsapp' ? <WhatsAppConfig /> : active === 'instagram' ? <InstagramCard key={accountId} /> : <ChannelsCard key={accountId} />}
      {/* WhatsApp shows its keywords among its own settings rows. */}
      {active === 'instagram' && <ConsentKeywordsCard key={`${accountId}-${active}`} channel={active} />}
      {active !== 'channels' && <ChannelShortcuts channel={active} />}
    </div>
  );
}
