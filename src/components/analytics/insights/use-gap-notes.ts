'use client';

import { useTranslations } from 'next-intl';

import type { FigureGaps } from '@/lib/analytics/known-days';

/** What is missing in Meta's figures, in the same words on the Spend page, the message costs card and the usage alerts. */
export function useGapNotes(): (gaps: FigureGaps | undefined) => string[] {
  const t = useTranslations('Analytics.spend');
  return (gaps) => (gaps ? [
    gaps.waiting > 0 && t('unread', { count: gaps.waiting }),
    gaps.never > 0 && t('neverRead', { count: gaps.never }),
    gaps.open && t('lastDays'),
  ].filter((note): note is string => Boolean(note)) : []);
}
