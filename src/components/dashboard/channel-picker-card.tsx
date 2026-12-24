'use client';

/**
 * "Which channels do you use?" (Stage 1 onboarding). Shown on the dashboard
 * while the workspace has never picked channels (no workspace_channels row)
 * and has no WhatsApp number or Instagram account attached, so long-standing
 * WhatsApp workspaces never see it. An admin picks WhatsApp, Instagram or
 * both; the choice is written through PUT /api/account/channels, which
 * enforces the plan and platform gates. Everyone else sees that the admin has
 * not picked yet. Settings › Channels changes the choice later.
 */

import { useState } from 'react';
import Link from 'next/link';
import { AtSign, Layers, Loader2, MessageCircle } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { GROUP_SURFACE } from '@/components/ai/kit/page-kit';
import { Button } from '@/components/ui/button';
import { useCan } from '@/hooks/use-can';
import { ChannelsSaveError, useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import type { ChannelChanges, WorkspaceChannels } from '@/lib/channels/workspace';
import { cn } from '@/lib/utils';
import type { Channel } from '@/types';

export type ChannelChoice = 'whatsapp' | 'instagram' | 'both';

export const CHOICES: Record<ChannelChoice, ChannelChanges> = {
  whatsapp: { whatsapp: true, instagram: false },
  instagram: { whatsapp: false, instagram: true },
  both: { whatsapp: true, instagram: true },
};

/** The picker shows while no channel was ever chosen and nothing is connected. */
export function showChannelPicker(channels: WorkspaceChannels | null): boolean {
  if (!channels || channels.chosen) return false;
  return Object.values(channels.channels).every((channel) => channel.connection === 'none');
}

/**
 * The channel a refused choice is about: channel_connected names the channel
 * the choice turns off (the other one); plan and platform refusals are Instagram's.
 */
export function refusedChannel(choice: ChannelChoice, code: string | null): Channel {
  if (code === 'channel_connected') return choice === 'instagram' ? 'whatsapp' : 'instagram';
  return 'instagram';
}

const PLAN_PATH = '/settings?tab=plan';
const SERVER_CODES = new Set(['invalid_request', 'channel_connected', 'last_channel', 'plan_required', 'platform_off']);

export function ChannelPickerCard() {
  const t = useTranslations('Channels.picker');
  const tErrors = useTranslations('Channels.errors');
  const tNames = useTranslations('Channels.names');
  const canEdit = useCan('edit-settings');
  const { data, save } = useWorkspaceChannels();
  const [saving, setSaving] = useState<ChannelChoice | null>(null);

  if (!data || !showChannelPicker(data)) return null;
  const instagram = data.channels.instagram;
  const instagramBlocked = instagram.available ? null : instagram.unavailableReason;

  const choose = async (choice: ChannelChoice) => {
    setSaving(choice);
    try {
      await save(CHOICES[choice]);
    } catch (err) {
      const code = err instanceof ChannelsSaveError ? err.code : null;
      toast.error(code && SERVER_CODES.has(code)
        ? tErrors(code as 'plan_required', { channel: tNames(refusedChannel(choice, code)) })
        : tErrors('saveFailed'));
      setSaving(null);
    }
  };

  const options: { choice: ChannelChoice; icon: typeof MessageCircle; title: string; description: string }[] = [
    { choice: 'whatsapp', icon: MessageCircle, title: t('whatsappTitle'), description: t('whatsappDescription') },
    { choice: 'instagram', icon: AtSign, title: t('instagramTitle'), description: t('instagramDescription') },
    { choice: 'both', icon: Layers, title: t('bothTitle'), description: t('bothDescription') },
  ];

  return (
    <section aria-labelledby="home-channel-picker" data-testid="channel-picker" data-support-area="home.channel-picker"
      data-slot="grouped-list-group" className={cn(GROUP_SURFACE, 'overflow-hidden')}>
      <div className="px-4 pt-4">
        <h2 id="home-channel-picker" className="text-headline text-foreground">{t('title')}</h2>
        <p className="text-muted-foreground mt-1 text-sm">{t('description')}</p>
      </div>
      {!canEdit ? (
        <p className="text-muted-foreground px-4 pt-3 pb-4 text-sm">{t('waitingForAdmin')}</p>
      ) : (
        <div className="mt-2">
          {options.map(({ choice, icon: Icon, title, description }) => {
            const blocked = choice !== 'whatsapp' ? instagramBlocked : null;
            return (
              <div key={choice} data-channel-choice={choice}
                className={cn('not-first:before:bg-separator relative flex min-h-13 flex-wrap items-center gap-3 px-4 py-2.5 not-first:before:absolute not-first:before:start-16 not-first:before:end-0 not-first:before:top-0 not-first:before:h-px', blocked && 'opacity-70')}>
                <span className="bg-primary-soft text-primary flex size-9 shrink-0 items-center justify-center rounded-lg">
                  <Icon className="size-4" aria-hidden="true" />
                </span>
                {/* The basis makes the button drop below the text on a phone instead of squeezing it. */}
                <span className="min-w-0 flex-1 basis-40">
                  <span className="text-foreground block text-[15px] font-semibold">{title}</span>
                  <span className="text-muted-foreground block text-[13px]">{description}</span>
                </span>
                <span className="ms-auto shrink-0">
                  {blocked === 'platform_off' ? (
                    <span className="text-muted-foreground text-xs font-medium">{t('comingSoon')}</span>
                  ) : blocked === 'plan' ? (
                    <Link href={PLAN_PATH} className="text-primary inline-flex items-center text-[13px] font-medium underline-offset-2 hover:underline pointer-coarse:min-h-11">
                      {t('upgrade')}
                    </Link>
                  ) : (
                    <Button type="button" size="sm" variant="outline" disabled={saving !== null} onClick={() => void choose(choice)}>
                      {saving === choice && <Loader2 className="size-3.5 animate-spin" />}
                      {saving === choice ? t('saving') : t('choose')}
                    </Button>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
