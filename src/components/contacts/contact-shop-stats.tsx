'use client';

// The contact profile's shop figures: loads the contact summary itself, so the profile only places it.
// An extra to the order list: while loading and on an error it shows nothing.
// Mounted only while CONTACT_SHOP_STATS_ENABLED is on, so an off switch costs no request.
import { createContext, useEffect, useState } from 'react';

import { loadContactSummary } from '@/components/inbox/sidebar-commerce';
import type { ShopStats } from '@/lib/contacts/commerce-summary';
import { ShopStatsBlock } from './shop-stats';

/** CONTACT_SHOP_STATS_ENABLED for the Contacts screen's side panel: read by the contacts layout on the server, given by ContactsShell. */
export const ShopStatsSwitch = createContext(false);

export function ContactShopStats({ contactId }: { contactId: string }) {
  const [loaded, setLoaded] = useState<{ contactId: string; stats: ShopStats | null } | null>(null);
  useEffect(() => {
    let stale = false;
    loadContactSummary(contactId).then(
      (summary) => { if (!stale) setLoaded({ contactId, stats: summary.shop_stats ?? null }); },
      () => undefined,
    );
    return () => { stale = true; };
  }, [contactId]);
  return <ShopStatsBlock stats={loaded?.contactId === contactId ? loaded.stats : null} />;
}
