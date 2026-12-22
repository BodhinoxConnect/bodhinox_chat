'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import { MESSAGE_SOUND_EVENT, playMessageSound, unlockMessageSound, type MessageSoundView } from '@/lib/notifications/message-sound-store';
import { SettingsGroup, SettingsRow, SettingsSwitchRow } from './settings-row';

/** Settings › Notifications: the member's own message sound (v3.0-g). Saved at once, like the urgent alerts. */
export function MessageSoundCard({ initial }: { initial: MessageSoundView }) {
  const t = useTranslations('MessageSound');
  const [saved, setSaved] = useState(initial);
  const [volume, setVolume] = useState(initial.volume);
  const [busy, setBusy] = useState(false);

  // The switch moves only once the save went through; a failed volume save goes back to the stored one.
  const save = async (next: MessageSoundView) => {
    setBusy(true);
    try {
      const response = await authFetch('/api/notifications/sound', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next.enabled, volume: next.volume }),
      });
      if (!response.ok) throw new Error('save');
      const { message_sound } = (await response.json()) as { message_sound: MessageSoundView };
      setSaved(message_sound);
      window.dispatchEvent(new CustomEvent(MESSAGE_SOUND_EVENT, { detail: message_sound }));
      toast.success(t('saved'));
    } catch {
      setVolume(saved.volume);
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
  };
  const saveVolume = () => {
    if (volume !== saved.volume) void save({ ...saved, volume });
  };

  return (
    <SettingsGroup title={t('groupTitle')} footer={t('hint')}>
      <SettingsSwitchRow title={t('toggle')}
        control={<Switch checked={saved.enabled} disabled={busy} aria-label={t('toggle')} onCheckedChange={(enabled) => void save({ ...saved, enabled })} />} />
      {saved.enabled && (
        <SettingsRow label={t('volume')}>
          <div className="flex items-center gap-3">
            <input type="range" min={0} max={100} step={10} value={volume} aria-label={t('volume')}
              className="h-11 min-w-0 flex-1 accent-primary sm:h-9" onChange={(e) => setVolume(Number(e.target.value))}
              onPointerUp={saveVolume} onKeyUp={saveVolume} onBlur={saveVolume} />
            <Button type="button" variant="outline" size="sm" onClick={() => { unlockMessageSound(); playMessageSound(volume); }}>{t('test')}</Button>
          </div>
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}
