'use client';

/**
 * The on/off switch at the top of a channel's own settings page (WhatsApp,
 * Instagram). It sends the same PUT /api/account/channels as before and
 * mirrors the server's rules: a connected channel cannot be turned off (the
 * row is then left out, a locked switch is clutter), one channel stays on,
 * Instagram needs the plan and the platform. A refusal still shows the
 * server's reason. Members see the switch read-only.
 */

import { useState } from 'react';
import Link from 'next/link';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { buttonVariants } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { useCan } from '@/hooks/use-can';
import { ChannelsSaveError, useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { cn } from '@/lib/utils';
import type { WorkspaceChannels } from '@/lib/channels/workspace';
import type { Channel } from '@/types';
import { SettingsGroup, SettingsSwitchRow } from './settings-row';

export const PLAN_PATH = '/settings?tab=plan';
export const SERVER_CODES = new Set(['invalid_request', 'channel_connected', 'last_channel', 'plan_required', 'platform_off']);

/** Why a channel's switch cannot be flipped right now, or null when it can. */
export function switchBlock(channels: WorkspaceChannels, channel: Channel):
  'unavailable' | 'connected' | 'lastChannel' | null {
  const state = channels.channels[channel];
  if (!state.available) return 'unavailable';
  if (state.enabled && state.connection !== 'none') return 'connected';
  if (state.enabled && channels.enabled.length === 1) return 'lastChannel';
  return null;
}

/**
 * Whether the workspace uses this channel: null while the shared channel state
 * loads; true when it could not load, so the page still works as before.
 */
export function useChannelEnabled(channel: Channel): boolean | null {
  const { data, error } = useWorkspaceChannels();
  if (data) return data.channels[channel].enabled;
  return error ? true : null;
}

export function ChannelEnableRow({ channel }: { channel: Channel }) {
  const t = useTranslations('Channels.settings');
  const tErrors = useTranslations('Channels.errors');
  const tNames = useTranslations('Channels.names');
  const tPicker = useTranslations('Channels.picker');
  const canEdit = useCan('edit-settings', 'own');
  const { data, refresh, save } = useWorkspaceChannels();
  const [saving, setSaving] = useState(false);

  if (!data) return null;
  const state = data.channels[channel];
  const block = switchBlock(data, channel);
  // On and locked because it is connected, or on for a member who cannot change it: nothing to do here.
  if (state.enabled && (block === 'connected' || !canEdit)) return null;

  const name = tNames(channel);
  const hint = block === 'unavailable'
    ? (state.unavailableReason === 'plan' ? t('notIncluded') : t('notAvailableYet'))
    : !canEdit ? t('adminOnly')
    : block === 'lastChannel' ? t('lastChannel')
    : t('useChannelHint');

  const toggle = async (on: boolean) => {
    setSaving(true);
    try {
      await save({ [channel]: on });
      toast.success(t('saved'));
      // The rest of the page and the left menu read the shared copy.
      void refresh();
    } catch (err) {
      const code = err instanceof ChannelsSaveError ? err.code : null;
      toast.error(code && SERVER_CODES.has(code)
        ? tErrors(code as 'channel_connected', { channel: name })
        : tErrors('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsGroup testId={`channel-enable-${channel}`}>
      <SettingsSwitchRow
        title={t('useChannel', { channel: name })}
        description={hint}
        control={(
          <span className="flex items-center gap-2">
            {saving && <Loader2 className="text-muted-foreground size-3.5 animate-spin" />}
            {block === 'unavailable' && state.unavailableReason === 'plan' && canEdit && (
              <Link href={PLAN_PATH} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 sm:min-h-8')}>
                {tPicker('upgrade')}
              </Link>
            )}
            <Switch
              checked={state.enabled}
              disabled={!canEdit || saving || block !== null}
              onCheckedChange={(on: boolean) => void toggle(on)}
              aria-label={state.enabled ? t('turnOff', { channel: name }) : t('turnOn', { channel: name })}
            />
          </span>
        )}
      />
    </SettingsGroup>
  );
}
