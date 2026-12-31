'use client';

// A contact's shop figures (v1.4-h): paid orders, net spend and average order per currency, first and
// last order, buying rhythm and top categories. Shown in the chat side panel and, through
// ContactShopStats, on the contact profile. Nothing renders when the server sends no figures (switch
// off, or a viewer) or the contact has no paid order.
import { useFormatter, useLocale, useTranslations } from 'next-intl';

import { Bdi } from '@/components/ui/bdi';
import type { ShopStats } from '@/lib/contacts/commerce-summary';
import { formatMoney } from '@/lib/format/money';

/** A label and its figure; also in the activity details (activity-stats.tsx). */
export function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-end font-medium tabular-nums text-foreground">{children}</dd>
    </div>
  );
}

export function ShopStatsBlock({ stats }: { stats: ShopStats | null | undefined }) {
  const t = useTranslations('Contacts.shopStats');
  const locale = useLocale();
  const format = useFormatter();
  if (!stats || stats.orders === 0) return null;
  const date = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium' });
  // One line per currency: amounts in different currencies are never added up.
  const perCurrency = (amount: 'net_minor' | 'avg_minor') =>
    stats.spend.map((s) => <span key={s.currency} className="block">{formatMoney(s[amount], s.currency, { locale })}</span>);
  return (
    <div className="mb-2 text-xs">
      <dl className="flex flex-col gap-1">
        <Row label={t('paidOrders')}>{format.number(stats.orders)}</Row>
        <Row label={t('netSpend')}>{perCurrency('net_minor')}</Row>
        <Row label={t('averageOrder')}>{perCurrency('avg_minor')}</Row>
        {stats.first_order_at && <Row label={t('firstOrder')}>{date(stats.first_order_at)}</Row>}
        {stats.last_order_at && <Row label={t('lastOrder')}>{date(stats.last_order_at)}</Row>}
        {stats.avg_days_between !== null && <Row label={t('betweenOrders')}>{t('aboutDays', { days: stats.avg_days_between })}</Row>}
        {stats.categories.length > 0 && (
          <Row label={t('topCategories')}>{format.list(stats.categories.map((c) => <Bdi key={c.id}>{c.name}</Bdi>))}</Row>
        )}
      </dl>
      {stats.capped && <p className="mt-1 text-muted-foreground">{t('capped', { count: stats.orders })}</p>}
    </div>
  );
}
