'use client';

/**
 * What this browser can do about installing the app, shared by the mobile banner and the Settings row.
 * Chromium hands over its install prompt once (beforeinstallprompt), so it is kept here, not in a component.
 */
import { useSyncExternalStore } from 'react';

export type InstallState = 'off' | 'installed' | 'promptable' | 'ios' | 'unavailable';

export interface InstallPromptEvent extends Event {
  prompt(): Promise<unknown>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export const DISMISSED_KEY = 'bodhinox:pwa-install-dismissed';
const DISMISSED_FOR_MS = 30 * 24 * 60 * 60 * 1000;

export function installState(input: {
  enabled: boolean;
  standalone: boolean;
  hasPrompt: boolean;
  userAgent: string;
  maxTouchPoints: number;
  platform: string;
}): InstallState {
  if (!input.enabled) return 'off';
  if (input.standalone) return 'installed';
  if (input.hasPrompt) return 'promptable';
  // An iPad asking for desktop pages says it is a Mac; no Mac has a touch screen.
  const ios = /iPad|iPhone|iPod/.test(input.userAgent) || (input.platform === 'MacIntel' && input.maxTouchPoints > 1);
  // A page opened inside another app (Instagram, Facebook) has no Add to Home Screen; only real browsers say Safari/.
  return ios && /Safari\//.test(input.userAgent) ? 'ios' : 'unavailable';
}

/** Hidden for 30 days after "Not now"; an unreadable or future value counts as never dismissed. */
export function shouldShowBanner(now: number, stored: string | null): boolean {
  const at = stored ? Number(stored) : NaN;
  return !(at <= now && now - at < DISMISSED_FOR_MS);
}

/** Whether the page runs as an installed app (iPhone Safari only has navigator.standalone). */
export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  return window.matchMedia?.('(display-mode: standalone)').matches === true
    || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/**
 * Runs while the page is still being parsed: the browser may hand over its prompt before React is ready,
 * and it does so only once. watchInstall picks the kept event up.
 */
export const PROMPT_CAPTURE_SCRIPT =
  "addEventListener('beforeinstallprompt',function(e){e.preventDefault();window.__pwaPrompt=e})";
type InstallWindow = Pick<Window, 'addEventListener' | 'removeEventListener'> & { __pwaPrompt?: InstallPromptEvent | null };

let enabled = false;
let deferred: InstallPromptEvent | null = null;
let installed = false;
let dismissed = false;
const listeners = new Set<() => void>();

function changed() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function setInstallEnabled(next: boolean): void {
  enabled = next;
  changed();
}

export function dismissBanner(): void {
  dismissed = true;
  try {
    localStorage.setItem(DISMISSED_KEY, String(Date.now()));
  } catch { /* storage blocked: hidden until the next load */ }
  changed();
}

/** Shows the browser's own install dialog. A prompt can be used once, so it is dropped either way. */
export async function promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  const event = deferred;
  if (!event) return 'unavailable';
  deferred = null;
  try {
    await event.prompt();
    return (await event.userChoice).outcome;
  } catch {
    return 'unavailable';
  } finally {
    changed();
  }
}

export function currentInstallState(): InstallState {
  return installState({
    enabled,
    standalone: installed || isStandalone(),
    hasPrompt: deferred !== null,
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    platform: navigator.platform ?? '',
  });
}

export function bannerDismissed(): boolean {
  if (dismissed) return true;
  try {
    return !shouldShowBanner(Date.now(), localStorage.getItem(DISMISSED_KEY));
  } catch {
    return false;
  }
}

/**
 * Turns the install offer on and listens for the browser's install events; returns the cleanup. The
 * browser's own mini banner is held back because the app shows its own.
 */
export function watchInstall(target: InstallWindow, onInstalled: () => void): () => void {
  const onPrompt = (event: Event) => {
    event.preventDefault();
    deferred = event as InstallPromptEvent;
    target.__pwaPrompt = null;
    changed();
  };
  const onDone = () => {
    installed = true;
    deferred = null;
    changed();
    onInstalled();
  };
  if (target.__pwaPrompt) deferred = target.__pwaPrompt;
  // Taken once: a used prompt must not come back when the signed-in layout mounts again.
  target.__pwaPrompt = null;
  setInstallEnabled(true);
  target.addEventListener('beforeinstallprompt', onPrompt);
  target.addEventListener('appinstalled', onDone);
  return () => {
    target.removeEventListener('beforeinstallprompt', onPrompt);
    target.removeEventListener('appinstalled', onDone);
    setInstallEnabled(false);
  };
}

export function useInstallState(): InstallState {
  return useSyncExternalStore(subscribe, currentInstallState, () => 'off');
}

export function useBannerDismissed(): boolean {
  return useSyncExternalStore(subscribe, bannerDismissed, () => true);
}
