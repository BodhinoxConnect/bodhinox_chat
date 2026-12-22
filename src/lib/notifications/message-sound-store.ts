'use client';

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

let context: AudioContext | null = null;

/** Lets this tab play sound. Must be called from a click, tap or key press. */
export function unlockMessageSound(): void {
  if (typeof window === 'undefined') return;
  try {
    if (!context) {
      const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Context) return;
      context = new Context();
    }
    void context.resume().catch(() => undefined);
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
