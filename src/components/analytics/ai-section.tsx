'use client';

import { useFormatter, useTranslations } from 'next-intl';

import type { AiStats } from '@/lib/analytics/queries';
import type { AiCostEstimate } from '@/lib/analytics/ai-cost';
import { Empty } from './insights/parts';
import { Block } from './kit/block';
import { MetricStrip } from './kit/metric-strip';

/**
 * AI agent figures. Each figure opens its records where a filtered list exists
 * (resolved chats, chats handed to a person, unanswered questions). Admins also
 * see the estimated AI cost: tokens x list price, never the provider's invoice.
 */
export function AiSection({
  stats,
  cost = null,
  loading,
  refreshing,
  error,
  onRetry,
}: {
  stats: AiStats | null;
  /** Admins only (null for other roles): tokens x the model price table. */
  cost?: AiCostEstimate | null;
  loading: boolean;
  refreshing?: boolean;
  error: boolean;
  onRetry: () => void;
}) {
  const t = useTranslations('Analytics.ai');
  const format = useFormatter();
  const te = useTranslations('Analytics');
  const none = !!stats && stats.aiReplies === 0 && stats.handoffs === 0 && !cost?.promptTokens;
  const n = (v: number) => format.number(v);
  return (
    <Block title={t('title')} sub={t('description')} flush={!!stats && !none} height="h-24" loading={loading} refreshing={refreshing} error={error} onRetry={onRetry}>
      {none ? <Empty title={te('emptyTitle')} text={te('emptyHint')} /> : stats && (
        <MetricStrip bare className="rounded-none border-0" items={[
          { key: 'rate', label: t('resolutionRate'), value: stats.resolutionRate == null ? '–' : format.number(stats.resolutionRate, { style: 'percent', maximumFractionDigits: 0 }),
            note: t('resolvedByAi', { count: stats.resolvedByAi }), href: '/inbox?filter=lifecycle-resolved' },
          { key: 'replies', label: t('replies'), value: n(stats.aiReplies) },
          { key: 'conversations', label: t('conversations'), value: n(stats.aiConversations) },
          { key: 'handoffs', label: t('handoffs'), value: n(stats.handoffs), href: '/inbox?filter=lifecycle-requesting' },
          { key: 'unanswered', label: t('unanswered'), value: n(stats.unansweredRecorded), href: '/agents?tab=quality' },
          ...(cost ? [{ key: 'cost', label: t('estimatedCost'), value: format.number(cost.estimatedUsd, { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }),
            note: cost.unpricedTokens > 0 ? t('estimatedCostUnpriced', { tokens: n(cost.unpricedTokens) }) : t('estimatedCostNote', { tokens: n(cost.promptTokens + cost.completionTokens) }),
            href: '/settings?tab=ai-usage' }] : []),
        ]} />
      )}
    </Block>
  );
}
