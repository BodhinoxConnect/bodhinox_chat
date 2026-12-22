'use client';

import { useEffect, useState } from 'react';
import { authFetch } from '@/lib/auth/client';
import type { SendGuardSettingsJson } from '@/lib/send-guard/settings';

/** GET/PUT /api/account/send-guard. */
export interface SendGuardData {
  settings: SendGuardSettingsJson;
  defaults: SendGuardSettingsJson;
  limits: { weekly_max: number };
  time_zone: string;
  quiet_now: boolean;
}

/** ie-a: the workspace's quiet hours and weekly limit; null while SEND_GUARD_ENABLED is off (404), loading or unreachable. */
export function useSendGuard(): SendGuardData | null {
  const [data, setData] = useState<SendGuardData | null>(null);
  useEffect(() => {
    let live = true;
    authFetch('/api/account/send-guard', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => { if (live && json?.settings) setData(json); })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  return data;
}
