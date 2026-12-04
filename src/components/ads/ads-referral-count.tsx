'use client';

// The count of conversations started from ads in the last 30 days, under the
// setup checklist while ads are not usable yet. Referral capture needs no Meta
// approval, so it works before setup (GET /api/meta-ads/referrals/summary).

import { useEffect, useState } from 'react';
import { MessageCircle } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { authFetch } from '@/lib/auth/client';

export function AdsReferralCount() {
  const t = useTranslations('Ads.notEnabled');
  const [count, setCount] = useState<number | null>(null);

  useEffect(() => {
    let live = true;
    authFetch('/api/meta-ads/referrals/summary', { cache: 'no-store' })
      .then(async (res) => (res.ok ? ((await res.json()) as { conversations?: unknown }) : null))
      .then((body) => {
        if (live && typeof body?.conversations === 'number') setCount(body.conversations);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  if (count === null) return null;
  return (
    <p className="flex items-center gap-2 text-sm tabular-nums text-muted-foreground" data-testid="ads-referral-count">
      <MessageCircle className="size-4 shrink-0 text-primary" aria-hidden />
      {t('adClicks', { count })}
    </p>
  );
}
