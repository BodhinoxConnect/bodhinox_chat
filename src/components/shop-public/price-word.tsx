'use client';

import { useTranslations } from 'next-intl';

/** Says which price follows, for screen readers alone: where the old one comes first, its line through it is all that tells them apart. */
export function PriceWord({ kind }: { kind: 'old' | 'now' }) {
  const t = useTranslations('ShopPublic.priceWords');
  return <span className="sr-only">{t(kind)} </span>;
}
