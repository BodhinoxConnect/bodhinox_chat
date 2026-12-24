'use client';

/** Where the back and forward arrows of Settings lead: only to another Settings page, never out of Settings. */

import { useSyncExternalStore } from 'react';

import { appFromParams } from './app-list';

/** How far to move in the browser's history; 0 = there is nowhere to go. */
export interface SettingsSteps { back: number; forward: number }

/** The page an address shows, or null outside Settings. */
function pageOf(url: string | null): string | null {
  if (!url) return null;
  const { pathname, searchParams } = new URL(url, 'http://local');
  return pathname === '/settings' ? `${searchParams.get('tab') || 'overview'}/${appFromParams(searchParams) ?? ''}` : null;
}

/** Steps over addresses that show the same page, so a press always changes something. */
export function settingsSteps(urls: readonly (string | null)[], at: number): SettingsSteps {
  const here = pageOf(urls[at] ?? null);
  const find = (way: 1 | -1) => {
    for (let i = at + way; i >= 0 && i < urls.length; i += way) {
      const page = pageOf(urls[i]);
      if (page === null) return 0;
      if (page !== here) return i - at;
    }
    return 0;
  };
  return { back: find(-1), forward: find(1) };
}

// An older browser does not tell what is in its history; there the arrows stay on, one step each.
const history = () => (typeof window === 'undefined' ? undefined : (window as { navigation?: Navigation }).navigation);
const subscribe = (changed: () => void) => {
  const nav = history();
  nav?.addEventListener('currententrychange', changed);
  return () => nav?.removeEventListener('currententrychange', changed);
};
const read = () => {
  const nav = history();
  if (!nav) return '-1,1';
  const { back, forward } = settingsSteps(nav.entries().map((entry) => entry.url), nav.currentEntry?.index ?? -1);
  return `${back},${forward}`;
};

export function useSettingsSteps(): SettingsSteps {
  const [back, forward] = useSyncExternalStore(subscribe, read, () => '0,0').split(',').map(Number);
  return { back, forward };
}
