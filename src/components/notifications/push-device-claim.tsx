'use client';

import { useEffect } from 'react';

import { claimPushDevice } from '@/lib/notifications/push-client';

/** On each signed-in page load, ties this browser's push to the current session (v1.1-k). Shows nothing. */
export function PushDeviceClaim() {
  useEffect(() => { void claimPushDevice(); }, []);
  return null;
}
