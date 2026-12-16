'use client';

import { useEffect } from 'react';

import { useInstallState, type InstallState } from './install-state';

/** Puts the number on the installed app's icon; 0 clears it. Nothing in a normal tab or while the switch is off. */
export function showAppBadge(state: InstallState, count: number): void {
  if (state !== 'installed' || !('setAppBadge' in navigator)) return;
  // iPhone refuses until notifications are allowed: the badge is an extra, so a refusal is ignored.
  (count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge()).catch(() => undefined);
}

/** Keeps the installed app's badge on the unread count; cleared when the signed-in app goes away (sign-out). */
export function useAppBadge(count: number): void {
  const state = useInstallState();
  useEffect(() => showAppBadge(state, count), [state, count]);
  useEffect(() => () => showAppBadge(state, 0), [state]);
}
