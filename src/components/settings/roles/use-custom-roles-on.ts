'use client';

import { useEffect, useState } from 'react';

import { authFetch } from '@/lib/auth/client';

/** True or false as the server says; null when it could not be read (tried twice). */
async function readSwitch(): Promise<boolean | null> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await authFetch('/api/account/my-access', { cache: 'no-store' });
      if (res.ok) return ((await res.json()) as { custom_roles_enabled?: unknown } | null)?.custom_roles_enabled === true;
    } catch { /* the next attempt, or null */ }
  }
  return null;
}

/**
 * Are custom roles offered (CUSTOM_ROLES_ENABLED on the server)? `on` is null until the answer is here and stays null
 * when it cannot be read (`failed`; `retry` asks again). Asked only for `ask`: owners and full admins, who are the only
 * ones with something to see.
 */
export function useCustomRolesOn(ask: boolean): { on: boolean | null; failed: boolean; retry: () => void } {
  const [on, setOn] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (!ask) return;
    let live = true;
    void readSwitch().then((answer) => { if (live) { setOn(answer); setFailed(answer === null); } });
    return () => { live = false; };
  }, [ask, asked]);
  return { on: ask ? on : false, failed: ask && failed, retry: () => { setFailed(false); setAsked((n) => n + 1); } };
}
