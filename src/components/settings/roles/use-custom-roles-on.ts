'use client';

import { useEffect, useState } from 'react';

import { authFetch } from '@/lib/auth/client';

/**
 * Are custom roles offered (CUSTOM_ROLES_ENABLED on the server)? Null until the answer is here; false when it cannot be
 * read. Asked only for `ask`: owners and full admins, who are the only ones with something to see.
 */
export function useCustomRolesOn(ask: boolean): boolean | null {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    if (!ask) return;
    let live = true;
    void authFetch('/api/account/my-access', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { custom_roles_enabled?: unknown } | null) => { if (live) setOn(body?.custom_roles_enabled === true); })
      .catch(() => { if (live) setOn(false); });
    return () => { live = false; };
  }, [ask]);
  return ask ? on : false;
}
