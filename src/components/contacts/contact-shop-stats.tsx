'use client';

// The contact profile's shop figures: loads the contact summary itself, so the profile only places it.
// An extra to the order list: while loading, on an error and with the switch off it shows nothing.
import { useEffect, useState } from 'react';

import { loadContactSummary } from '@/components/inbox/sidebar-commerce';
import type { ShopStats } from '@/lib/contacts/commerce-summary';
import { ShopStatsBlock } from './shop-stats';

export function ContactShopStats({ contactId }: { contactId: string }) {
  const [loaded, setLoaded] = useState<{ contactId: string; stats: ShopStats | null } | null>(null);
  useEffect(() => {
    let stale = false;
    loadContactSummary(contactId).then(
      (summary) => { if (!stale) setLoaded({ contactId, stats: summary.shop_stats }); },
      () => undefined,
    );
    return () => { stale = true; };
  }, [contactId]);
  return <ShopStatsBlock stats={loaded?.contactId === contactId ? loaded.stats : null} />;
}
