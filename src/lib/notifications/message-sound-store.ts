'use client';

import { QUIET_HOURS_EVENT, type QuietHoursView } from './quiet-hours-store';

/**
 * This tab's copy of the member's message sound (v3.0-g) and the player. Loaded by the dashboard listener
 * and updated when Settings › Notifications saves. null = MESSAGE_SOUND_ENABLED is off or nothing loaded.
 *
 * Browsers keep an AudioContext suspended until the person has used the page, so a tab nobody has clicked
 * in stays silent.
 */
export const MESSAGE_SOUND_EVENT = 'bodhinox:message-sound';

export interface MessageSoundView {
  enabled: boolean;
  volume: number;
}

let current: MessageSoundView | null = null;
const listeners = new Set<() => void>();

export function setMessageSound(view: MessageSoundView | null): void {
  current = view;
  for (const listener of listeners) listener();
}

export function currentMessageSound(): MessageSoundView | null {
  return current;
}

/** Shaped for `useSyncExternalStore`, with messageSoundOn as the snapshot. */
export function subscribeMessageSound(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

export function messageSoundOn(): boolean {
  return current?.enabled === true;
}

let otherTabs: { accountId: string; channel: BroadcastChannel } | null = null;

/** What tabs tell each other: the sound choice, or the quiet hours that hold the sound and desktop alerts back. */
type TabMessage = { accountId: string } & (MessageSoundView | { quiet_hours: QuietHoursView });

/**
 * Listens for a choice saved in another tab of the same workspace and repeats it here as MESSAGE_SOUND_EVENT, or as
 * QUIET_HOURS_EVENT for quiet hours. Also opens the way the two publish functions tell them. Returns the cleanup.
 */
export function connectMessageSoundTabs(accountId: string): () => void {
  if (typeof window === 'undefined' || !window.BroadcastChannel) return () => undefined;
  const channel = new window.BroadcastChannel(MESSAGE_SOUND_EVENT);
  const mine = { accountId, channel };
  otherTabs = mine;
  channel.onmessage = ({ data }: MessageEvent<TabMessage>) => {
    if (data?.accountId !== accountId) return;
    if ('quiet_hours' in data) window.dispatchEvent(new CustomEvent(QUIET_HOURS_EVENT, { detail: data.quiet_hours }));
    else window.dispatchEvent(new CustomEvent(MESSAGE_SOUND_EVENT, { detail: { enabled: data.enabled, volume: data.volume } }));
  };
  return () => {
    channel.close();
    if (otherTabs === mine) otherTabs = null;
  };
}

/** Tells this tab and the member's other tabs about a saved choice. */
export function publishMessageSound(view: MessageSoundView): void {
  window.dispatchEvent(new CustomEvent(MESSAGE_SOUND_EVENT, { detail: view }));
  otherTabs?.channel.postMessage({ accountId: otherTabs.accountId, enabled: view.enabled, volume: view.volume });
}

/** Tells this tab and the member's other tabs about saved quiet hours. */
export function publishQuietHours(view: QuietHoursView): void {
  window.dispatchEvent(new CustomEvent(QUIET_HOURS_EVENT, { detail: view }));
  otherTabs?.channel.postMessage({ accountId: otherTabs.accountId, quiet_hours: view });
}

let context: AudioContext | null = null;

/**
 * Lets this tab play sound. Must be called from a click, tap or key press; cheap to call on every one, since a
 * phone can suspend the context again. Settles once the browser has answered, and never rejects.
 */
export async function unlockMessageSound(): Promise<void> {
  if (typeof window === 'undefined' || context?.state === 'running') return;
  try {
    if (!context) {
      const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Context) return;
      context = new Context();
    }
    await context.resume();
  } catch {
    // No audio device or a blocked context: this tab stays silent.
  }
}

/** Whether playMessageSound would be heard in this tab. Ask before taking the shared 3-second slot. */
export function canPlayMessageSound(volume: number): boolean {
  return context?.state === 'running' && volume > 0;
}

/** Two short notes, about 0.3 s. False when this tab cannot play. Never throws. */
export function playMessageSound(volume: number): boolean {
  if (!context || !canPlayMessageSound(volume)) return false;
  try {
    const start = context.currentTime;
    const gain = context.createGain();
    gain.gain.setValueAtTime((Math.min(volume, 100) / 100) * 0.3, start);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.3);
    gain.connect(context.destination);
    [880, 1174.66].forEach((frequency, i) => {
      const note = context!.createOscillator();
      note.type = 'sine';
      note.frequency.value = frequency;
      note.connect(gain);
      note.start(start + i * 0.14);
      note.stop(start + i * 0.14 + 0.12);
    });
    return true;
  } catch {
    return false;
  }
}
