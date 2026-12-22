'use client';

import { useSyncExternalStore } from 'react';

import { inStoreApp } from '@/lib/pwa/store-app';

const never = () => () => undefined;

/** Whether the page runs inside the Android app; false on the server and while hydrating. */
export function useStoreApp(): boolean {
  return useSyncExternalStore(never, inStoreApp, () => false);
}
