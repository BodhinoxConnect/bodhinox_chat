'use client';

// The contact summary for the contact profile: its shop figures (CONTACT_SHOP_STATS_ENABLED) and activity details
// (CONTACT_TOOLS_ENABLED). With both switches off nothing is requested.
import { createContext, useEffect, useState } from 'react';

import { loadContactSummary } from '@/components/inbox/sidebar-commerce';
import type { ContactCommerceSummary } from '@/lib/contacts/commerce-summary';

/** CONTACT_SHOP_STATS_ENABLED for the Contacts screen's side panel: read by the contacts layout on the server, given by ContactsShell. */
export const ShopStatsSwitch = createContext(false);

/**
 * The contact summary for the profile's shop figures and activity details, in one request; none while `on` is false.
 * `summary` is undefined while it loads and null when it failed.
 */
export function useContactSummary(contactId: string, on: boolean): ContactCommerceSummary | null | undefined {
  const [loaded, setLoaded] = useState<{ contactId: string; summary: ContactCommerceSummary | null } | null>(null);
  useEffect(() => {
    if (!on) return;
    let stale = false;
    loadContactSummary(contactId).then(
      (summary) => { if (!stale) setLoaded({ contactId, summary }); },
      () => { if (!stale) setLoaded({ contactId, summary: null }); },
    );
    return () => { stale = true; };
  }, [contactId, on]);
  return loaded?.contactId === contactId ? loaded.summary : undefined;
}
