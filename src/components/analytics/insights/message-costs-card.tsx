'use client';

/**
 * Analytics > Campaigns: what this month's WhatsApp messages cost at Meta (owners and admins;
 * /api/analytics/message-costs). Billable messages and cost per category from Meta's daily pricing
 * analytics, free messages from delivered status webhooks, and a link to Meta's Billing Hub. Meta bills
 * the workspace directly, so this is always labelled as Meta's own, possibly day-old, figures.
 */

import { ExternalLink } from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';

import { buttonVariants } from '@/components/ui/button';
import { formatMajor } from '@/components/broadcasts/campaign-cost';
import { useReport } from '@/components/analytics/shared';
import type { MessageCostSummary } from '@/lib/analytics/message-costs';
import { InsightCard, Loadable } from './parts';

const KNOWN_CATEGORIES = new Set(['marketing', 'marketing_lite', 'utility', 'authentication', 'authentication_international', 'service', 'referral_conversion']);

export function MessageCostsCard() {
  const t = useTranslations('Analytics.messageCosts');
  const format = useFormatter();
  const locale = useLocale();
  const report = useReport<{ costs: MessageCostSummary }>('message-costs', 'preset=this_month');
  const costs = report.data?.costs;
  const n = (v: number) => format.number(v);
  const money = (cost: number | null, currency: string | null) => (cost === null || !currency ? t('costNotReported') : formatMajor(cost, currency, locale));
  const categoryName = (c: string) => (KNOWN_CATEGORIES.has(c) ? t(`categories.${c}`) : c);
  const freeTotal = costs ? costs.free.customerService + costs.free.entryPoint + costs.free.other : 0;

  return (
    <InsightCard span={12} title={t('title')} sub={t('sub')}
      tools={(
        <a href={costs?.billingUrl ?? 'https://business.facebook.com/latest/billing_hub/'} target="_blank" rel="noopener noreferrer"
          className={buttonVariants({ size: 'sm', variant: 'outline' })}>
          {t('billingLink')}<ExternalLink aria-hidden />
        </a>
      )}>
      <Loadable loading={report.loading} error={report.error} onRetry={report.retry} height="h-32">
        {costs && (
          <div className="space-y-3 text-sm" data-testid="message-costs-card">
            <div className="flex flex-wrap gap-6">
              {costs.totals.map((total) => (
                <div key={total.currency ?? 'none'}>
                  <p className="text-xs text-muted-foreground">{t('cost')}</p>
                  <p className="text-xl font-semibold tabular-nums text-foreground">{money(total.cost, total.currency)}</p>
                  <p className="text-xs text-muted-foreground tabular-nums">{t('billable')}: {n(total.billable)}</p>
                </div>
              ))}
              <div>
                <p className="text-xs text-muted-foreground">{t('free')}</p>
                <p className="text-xl font-semibold tabular-nums text-foreground">{n(freeTotal)}</p>
                <p className="text-xs text-muted-foreground tabular-nums">
                  {t('freeCustomerService')}: {n(costs.free.customerService)} · {t('freeEntryPoint')}: {n(costs.free.entryPoint)}
                  {costs.free.other > 0 ? ` · ${t('freeOther')}: ${n(costs.free.other)}` : ''}
                </p>
              </div>
            </div>
            {costs.categories.length ? (
              <table className="w-full text-left">
                <caption className="sr-only">{t('title')}</caption>
                <thead className="text-xs text-muted-foreground">
                  <tr>
                    <th scope="col" className="py-1.5 font-medium">{t('category')}</th>
                    <th scope="col" className="py-1.5 text-right font-medium">{t('billable')}</th>
                    <th scope="col" className="py-1.5 text-right font-medium">{t('cost')}</th>
                  </tr>
                </thead>
                <tbody>
                  {costs.categories.map((c) => (
                    <tr key={`${c.category}-${c.currency ?? ''}`} className="border-t border-border">
                      <td className="py-1.5">{categoryName(c.category)}</td>
                      <td className="py-1.5 text-right tabular-nums">{n(c.billable)}</td>
                      <td className="py-1.5 text-right tabular-nums">{money(c.cost, c.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <p className="text-muted-foreground">{t('noData')}</p>}
            <p className="text-xs text-muted-foreground">
              {t('note')}{' '}
              {costs.syncedAt ? t('syncedAt', { time: format.dateTime(new Date(costs.syncedAt), { dateStyle: 'medium', timeStyle: 'short' }) }) : t('notSynced')}
            </p>
          </div>
        )}
      </Loadable>
    </InsightCard>
  );
}
