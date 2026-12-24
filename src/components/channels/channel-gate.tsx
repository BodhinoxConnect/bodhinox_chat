'use client';

import type { ReactNode } from 'react';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { useState } from 'react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { AlertTriangle, Camera, MessageCircle, PlugZap } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { useCan } from '@/hooks/use-can';
import { ChannelsSaveError, useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { channelSettingsPath } from '@/lib/channels/routes';
import type { WorkspaceChannel } from '@/lib/channels/workspace';
import type { Channel } from '@/types';

/**
 * The /whatsapp and /instagram section layouts (Stage 1). An `off` or
 * `unavailable` channel shows an explanation instead of the page, so a shared
 * link still says why it shows nothing (never a 404); an enabled channel
 * renders the page, with a slim banner while it is not connected (`setup`)
 * or needs attention.
 *
 * This is presentation only: every API enforces role, tenancy and the
 * channel rules itself. If the state cannot be loaded the page still renders.
 */
/**
 * `exceptPath`: a page in the section that gates itself (the inbox does, so its server-side
 * ?c= redirect to the other channel's inbox still runs while this channel is off).
 */
export function ChannelGate({ channel, children, exceptPath }: { channel: Channel; children: ReactNode; exceptPath?: string }) {
  const { data, loading, error, refresh } = useWorkspaceChannels();
  const pathname = usePathname() ?? '';
  const t = useTranslations('ChannelGate');
  if (exceptPath && pathname === exceptPath) return <>{children}</>;

  if (!data) {
    if (loading && !error)
      return <PageLoading />;
    // Fail open: the APIs behind the page refuse what the workspace cannot do.
    return <>{children}</>;
  }
  const state = data.channels[channel];
  if (state.state === 'off' || state.state === 'unavailable')
    return <ChannelOffState state={state} onRetry={error ? refresh : undefined} />;
  // The inbox and the full-screen flow editor place the banner inside their own layout.
  const ownBanner = pathname === `/${channel}/inbox` || new RegExp(`^/${channel}/flows/[^/]+$`).test(pathname);
  return (
    <>
      {!ownBanner && <ChannelStatusBanner state={state} />}
      {children}
    </>
  );
}

/**
 * The Automation pages the old channel pages now open (src/lib/channels/moved-pages.ts): when `?channel=` names a
 * channel that is off or not available, the same explanation replaces the page, instead of another channel's
 * settings or an empty list. Any other link renders the page as it is.
 */
export function RequestedChannelGate({ children }: { children: ReactNode }) {
  const requested = useSearchParams().get('channel');
  const { data, loading, error, refresh } = useWorkspaceChannels();
  const t = useTranslations('ChannelGate');
  if (requested !== 'whatsapp' && requested !== 'instagram') return <>{children}</>;
  if (!data && loading && !error)
    return <p className="text-muted-foreground p-6 text-sm" role="status">{t('loading')}</p>;
  const state = data?.channels[requested];
  if (state?.state === 'off' || state?.state === 'unavailable')
    return <ChannelOffState state={state} onRetry={error ? refresh : undefined} />;
  return <>{children}</>;
}

/** The empty state for a channel that is turned off or not available. */
export function ChannelOffState({ state, onRetry }: { state: WorkspaceChannel; onRetry?: () => void }) {
  const t = useTranslations('ChannelGate');
  const tNames = useTranslations('Channels.names');
  const tErrors = useTranslations('Channels.errors');
  const canEdit = useCan('edit-settings');
  const { save } = useWorkspaceChannels();
  const [saving, setSaving] = useState(false);
  const name = tNames(state.channel);
  const Icon = state.channel === 'instagram' ? Camera : MessageCircle;

  const turnOn = async () => {
    setSaving(true);
    try {
      await save({ [state.channel]: true });
    } catch (error) {
      toast.error(error instanceof ChannelsSaveError && error.message ? error.message : tErrors('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const title = state.state === 'unavailable'
    ? t(state.unavailableReason === 'plan' ? 'unavailablePlanTitle' : 'unavailablePlatformTitle', { channel: name })
    : t('offTitle', { channel: name });

  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-3 px-4 py-16 text-center" data-channel-gate={state.state}>
      <Icon className="text-muted-foreground h-10 w-10" aria-hidden />
      <h1 className="text-lg font-semibold">{title}</h1>
      {state.state === 'off' && (
        <>
          <p className="text-muted-foreground text-sm">{canEdit ? t('offBodyAdmin') : t('offBodyMember')}</p>
          {canEdit ? (
            <Button onClick={turnOn} disabled={saving}>{t('turnOn', { channel: name })}</Button>
          ) : (
            <p className="text-sm font-medium">{t('askAdmin')}</p>
          )}
        </>
      )}
      {state.state === 'unavailable' && state.unavailableReason === 'plan' && canEdit && (
        <Link href="/settings?tab=plan" className="text-primary text-sm font-medium underline-offset-2 hover:underline">
          {t('seePlans')}
        </Link>
      )}
      {onRetry && (
        <Button variant="outline" size="sm" onClick={onRetry}>{t('retry')}</Button>
      )}
    </div>
  );
}

/**
 * The slim banner for an enabled channel that is not connected yet or needs attention; nothing otherwise.
 * `compact`: a small amber pill for a toolbar, the full sentence as its tooltip.
 * `inline`: one line of small text for a status line (the flow editor's, under the name): what is wrong, then Fix it.
 */
export function ChannelStatusBanner({ state, compact = false, inline = false }: { state: WorkspaceChannel; compact?: boolean; inline?: boolean }) {
  const t = useTranslations('ChannelGate');
  const canEdit = useCan('edit-settings');
  if (state.state !== 'setup' && state.state !== 'attention') return null;
  const setup = state.state === 'setup';
  const instagram = state.channel === 'instagram';
  const message = setup
    ? t(instagram ? 'setupInstagram' : 'setupWhatsapp')
    : t(instagram ? 'attentionInstagram' : 'attentionWhatsapp');
  const Icon = setup ? PlugZap : AlertTriangle;
  if (inline) {
    const short = setup ? t(instagram ? 'setupShortInstagram' : 'setupShortWhatsapp') : t(instagram ? 'attentionShortInstagram' : 'attentionShortWhatsapp');
    return (
      <span data-channel-banner={state.state} title={message} className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-amber-700 dark:text-amber-400">
        <Icon className="size-3 shrink-0" aria-hidden />
        <span className="sr-only">{message}</span>
        {/* The channel's name where room is short (the full sentence is the tooltip), the short sentence where there is room. */}
        <span aria-hidden className="@[100rem]:hidden">{instagram ? 'Instagram' : 'WhatsApp'}</span>
        <span aria-hidden className="hidden @[100rem]:inline">{short}</span>
        {canEdit ? (
          <Link href={channelSettingsPath(state.channel)}
            className="relative after:absolute after:-inset-x-2 after:-inset-y-3 after:content-[''] ml-1 shrink-0 rounded font-semibold text-amber-800 underline decoration-amber-500/50 underline-offset-2 hover:decoration-current focus-visible:outline-2 focus-visible:outline-amber-500 dark:text-amber-300">
            {setup ? t('connect') : t('fix')}
          </Link>
        ) : (
          <span className="ml-1 shrink-0">{t('askAdmin')}</span>
        )}
      </span>
    );
  }
  if (compact) {
    const short = setup ? t(instagram ? 'setupShortInstagram' : 'setupShortWhatsapp') : t(instagram ? 'attentionShortInstagram' : 'attentionShortWhatsapp');
    return (
      <span data-channel-banner={state.state} title={message}
        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-amber-500/12 pr-1 pl-2.5 text-xs font-medium text-amber-700 dark:bg-amber-400/12 dark:text-amber-300">
        {/* Which channel it is, always: the channel's own glyph with the warning sign. */}
        <ChannelGlyph channel={state.channel} />
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span className="sr-only">{message}</span>
        <span aria-hidden className="hidden truncate @7xl:inline">{short}</span>
        {canEdit ? (
          <Link href={channelSettingsPath(state.channel)}
            className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 font-semibold text-amber-800 transition-colors hover:bg-amber-500/25 focus-visible:outline-2 focus-visible:outline-amber-500 dark:text-amber-200">
            {setup ? t('connect') : t('fix')}
          </Link>
        ) : (
          <span className="shrink-0 px-1.5">{t('askAdmin')}</span>
        )}
      </span>
    );
  }
  const short = setup ? t(instagram ? 'setupShortInstagram' : 'setupShortWhatsapp') : t(instagram ? 'attentionShortInstagram' : 'attentionShortWhatsapp');
  return (
    <div
      data-channel-banner={state.state}
      title={message}
      className="mb-4 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 rounded-lg border border-amber-500/20 bg-amber-500/10 px-4 py-2 text-xs text-amber-700 dark:text-amber-400"
    >
      <Icon className="h-4 w-4 shrink-0" aria-hidden />
      {/* Phones: one line (the short sentence, then Fix it); the full sentence from sm up and for screen readers. */}
      <p className="sr-only sm:not-sr-only">{message}</p>
      <p aria-hidden className="sm:hidden">{short}</p>
      {setup && instagram && <p className="basis-full text-center">{t('instagramRoutingHint')}</p>}
      {canEdit ? (
        <Link href={channelSettingsPath(state.channel)} className="relative after:absolute after:-inset-x-2 after:-inset-y-3 after:content-[''] font-medium text-amber-800 underline-offset-2 hover:underline dark:text-amber-300">
          {setup ? t('connect') : t('fix')}
        </Link>
      ) : (
        <span className="font-medium">{t('askAdmin')}</span>
      )}
    </div>
  );
}
