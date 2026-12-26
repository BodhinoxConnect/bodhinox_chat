'use client';

/**
 * Analytics > Campaigns: what the period's WhatsApp messages cost at Meta (owners and admins;
 * /api/analytics/message-costs). Billable messages and cost per category from Meta's daily pricing
 * analytics, free messages from delivered status webhooks, and a link to Meta's Billing Hub. Meta bills
 * the workspace directly, so this is always labelled as Meta's own, possibly day-old, figures.
 */

import { ExternalLink } from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';

import { buttonVariants } from '@/components/ui/button';
import { formatMajor } from '@/components/broadcasts/campaign-cost';
import { Block } from '@/components/analytics/kit/block';
import { useReport } from '@/components/analytics/shared';
import type { MessageCostSummary } from '@/lib/analytics/message-costs';
import { useGapNotes } from './use-gap-notes';

const KNOWN_CATEGORIES = new Set(['marketing', 'marketing_lite', 'utility', 'authentication', 'authentication_international', 'service', 'referral_conversion']);

/** Meta's pricing category in the reader's language; one we do not know stays as Meta sent it. */
export function useCostCategoryName() {
  const t = useTranslations('Analytics.messageCosts');
  return (category: string) => (KNOWN_CATEGORIES.has(category) ? t(`categories.${category}`) : category);
}

/** `query`: the header's range. */
export function MessageCostsCard({ query }: { query: string }) {
  const t = useTranslations('Analytics.messageCosts');
  const gapNotes = useGapNotes();
  const format = useFormatter();
  const locale = useLocale();
  const report = useReport<{ range: { startDay: string }; costs: MessageCostSummary }>('message-costs', query, true, true);
  const costs = report.data?.costs;
  // Nothing older is stored, so the figures cover less than the period picked.
  const from = report.data && costs?.firstDay && costs.firstDay > report.data.range.startDay ? costs.firstDay : null;
  const n = (v: number) => format.number(v);
  const money = (cost: number | null, currency: string | null) => (cost === null || !currency ? t('costNotReported') : formatMajor(cost, currency, locale));
  const categoryName = useCostCategoryName();
  const freeTotal = costs ? costs.free.customerService + costs.free.entryPoint + costs.free.other : 0;

  return (
    <Block title={t('title')} sub={t('sub')} height="h-32"
      loading={report.loading} refreshing={report.refreshing} error={report.error} onRetry={report.retry}
      tools={(
        <a href={costs?.billingUrl ?? 'https://business.facebook.com/latest/billing_hub/'} target="_blank" rel="noopener noreferrer"
          className={buttonVariants({ size: 'sm', variant: 'outline' })}>
          {t('billingLink')}<ExternalLink aria-hidden />
        </a>
      )}>
      {costs && (
        <div className="space-y-3 text-sm" data-testid="message-costs-card">
          {from && <p className="text-xs font-medium text-muted-foreground">{t('figuresFrom', { date: format.dateTime(new Date(`${from}T00:00:00Z`), { dateStyle: 'medium', timeZone: 'UTC' }) })}</p>}
          {gapNotes(costs.gaps).map((note) => <p key={note} className="text-xs font-medium text-muted-foreground">{note}</p>)}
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
            <table className="w-full text-start">
              <caption className="sr-only">{t('title')}</caption>
              <thead className="text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="py-1.5 text-start font-medium">{t('category')}</th>
                  <th scope="col" className="py-1.5 text-end font-medium">{t('billable')}</th>
                  <th scope="col" className="py-1.5 text-end font-medium">{t('cost')}</th>
                </tr>
              </thead>
              <tbody>
                {costs.categories.map((c) => (
                  <tr key={`${c.category}-${c.currency ?? ''}`} className="border-t border-separator">
                    <td className="py-1.5">{categoryName(c.category)}</td>
                    <td className="py-1.5 text-end tabular-nums">{n(c.billable)}</td>
                    <td className="py-1.5 text-end tabular-nums">{money(c.cost, c.currency)}</td>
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
    </Block>
  );
}
