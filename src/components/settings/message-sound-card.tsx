'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import { MESSAGE_SOUND_EVENT, playMessageSound, publishMessageSound, unlockMessageSound, type MessageSoundView } from '@/lib/notifications/message-sound-store';
import { SettingsGroup, SettingsRow, SettingsSwitchRow } from './settings-row';

/** Settings › Notifications: the member's own message sound (v3.0-g). Saved at once, like the urgent alerts. */
export function MessageSoundCard({ initial }: { initial: MessageSoundView }) {
  const t = useTranslations('MessageSound');
  const [saved, setSaved] = useState(initial);
  const [volume, setVolume] = useState(initial.volume);
  const [busy, setBusy] = useState(false);

  const stored = useRef(initial);
  /** The choice asked for last: what is stored, or about to be. */
  const wanted = useRef(initial);
  const running = useRef(false);
  const keyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Saved in another tab.
  useEffect(() => {
    const onSaved = (event: Event) => {
      if (running.current) return;
      const view = (event as CustomEvent<MessageSoundView>).detail;
      clearTimeout(keyTimer.current);
      stored.current = wanted.current = view;
      setSaved(view);
      setVolume(view.volume);
    };
    window.addEventListener(MESSAGE_SOUND_EVENT, onSaved);
    return () => window.removeEventListener(MESSAGE_SOUND_EVENT, onSaved);
  }, []);

  // One save at a time, so an older one can never land last; whatever was asked for meanwhile goes next.
  // The switch moves only once the save went through; a failed volume save goes back to the stored one.
  const save = async (next: MessageSoundView) => {
    clearTimeout(keyTimer.current);
    wanted.current = next;
    if (running.current) return;
    running.current = true;
    setBusy(true);
    let sent: MessageSoundView;
    let ok: boolean;
    do {
      sent = wanted.current;
      try {
        const response = await authFetch('/api/notifications/sound', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: sent.enabled, volume: sent.volume }),
        });
        if (!response.ok) throw new Error('save');
        stored.current = ((await response.json()) as { message_sound: MessageSoundView }).message_sound;
        publishMessageSound(stored.current);
        ok = true;
      } catch {
        ok = false;
      }
    } while (sent !== wanted.current);
    wanted.current = stored.current;
    running.current = false;
    setSaved(stored.current);
    setBusy(false);
    if (ok) toast.success(t('saved'));
    else {
      setVolume(stored.current.volume);
      toast.error(t('failed'));
    }
  };
  const saveVolume = () => {
    clearTimeout(keyTimer.current);
    if (volume !== wanted.current.volume) void save({ ...wanted.current, volume });
  };
  // Arrow keys: one save after the last press. Leaving the slider saves at once.
  const saveVolumeSoon = () => {
    clearTimeout(keyTimer.current);
    keyTimer.current = setTimeout(saveVolume, 400);
  };
  const toggle = (enabled: boolean) => {
    // This click is what lets the tab play; the page's own listeners start only once the sound is on.
    if (enabled) void unlockMessageSound();
    void save({ enabled, volume });
  };

  return (
    <SettingsGroup title={t('groupTitle')} footer={t('hint')}>
      <SettingsSwitchRow title={t('toggle')}
        control={<Switch checked={saved.enabled} disabled={busy} aria-label={t('toggle')} onCheckedChange={toggle} />} />
      {saved.enabled && (
        <SettingsRow label={t('volume')}>
          <div className="flex items-center gap-3">
            <input type="range" min={0} max={100} step={10} value={volume} aria-label={t('volume')}
              className="h-11 min-w-0 flex-1 accent-primary sm:h-9" onChange={(e) => setVolume(Number(e.target.value))}
              onPointerUp={saveVolume} onKeyUp={saveVolumeSoon} onBlur={saveVolume} />
            <Button type="button" variant="outline" size="sm" onClick={() => void unlockMessageSound().then(() => playMessageSound(volume))}>{t('test')}</Button>
          </div>
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}
