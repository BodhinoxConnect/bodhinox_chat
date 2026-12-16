'use client';

import { useEffect, useState } from 'react';
import { authFetch } from '@/lib/auth/client';
import type { ConsentPolicy } from '@/lib/contacts/consent-events';

/**
 * v1.1-i: the consent policy (GET /api/account/consent-policy), asked once per page load. null while
 * CONSENT_STATUS_V2_ENABLED is off (404), still loading, or unreachable: today's UI stays exactly as it is.
 */
let cached: Promise<ConsentPolicy | null> | null = null;

function load(): Promise<ConsentPolicy | null> {
  cached ??= (async () => {
    try {
      const res = await authFetch('/api/account/consent-policy', { cache: 'no-store' });
      const body = res.ok ? ((await res.json()) as Partial<ConsentPolicy>) : null;
      if (!res.ok && res.status !== 404) cached = null; // signed out or a server error: ask again next time
      return body && typeof body.opt_out_blocks === 'string' ? (body as ConsentPolicy) : null;
    } catch {
      cached = null;
      return null;
    }
  })();
  return cached;
}

export function useConsentPolicy(): ConsentPolicy | null {
  const [policy, setPolicy] = useState<ConsentPolicy | null>(null);
  useEffect(() => {
    let live = true;
    void load().then((value) => { if (live) setPolicy(value); });
    return () => { live = false; };
  }, []);
  return policy;
}

/** Whether the v1.1-i consent screens show. */
export const useConsentV2 = (): boolean => useConsentPolicy() !== null;

/** After a save, so the next screen shows the saved values. */
export function rememberConsentPolicy(policy: ConsentPolicy): void {
  cached = Promise.resolve(policy);
}

/** Test seam: forget the shared copy. */
export function resetConsentV2ForTests(): void {
  cached = null;
}
