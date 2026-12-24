import { useEffect, useState } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';

/**
 * The shop's currency, read once when first needed. Null until it is known, also after a failed
 * read: an amount in the wrong currency's units would be wrong by 100 times or more. Without a
 * shop, the workspace's own currency.
 */
export function useStoreCurrency(needed: boolean): string | null {
  const { defaultCurrency } = useAuth();
  const [shop, setShop] = useState<{ configured: boolean; currency: string } | null>(null);
  useEffect(() => {
    if (!needed || shop) return;
    let cancelled = false;
    void authFetch('/api/commerce/settings', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => { if (!cancelled && data?.settings) setShop(data.settings); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [needed, shop]);
  return shop ? (shop.configured ? shop.currency : defaultCurrency) : null;
}
