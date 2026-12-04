'use client';

import { useFormatter, useTranslations } from 'next-intl';
import type { LimitKey } from '@/lib/billing/entitlements-catalogue';
import { splitBytes } from '@/lib/format/bytes';
import { isByteLimit } from './console-model';

/** A limit's label and amounts the way the app's usage meters show them (bytes in KB/MB/GB, null = unlimited). */
export function useLimitText() {
  const t = useTranslations('Settings.plan');
  const format = useFormatter();
  return {
    label: (key: string) => (key === 'storage_bytes' ? t('meters.storage') : t(`limits.${key as LimitKey}`)),
    amount: (key: string, n: number | null) => {
      if (n === null) return t('unlimited');
      if (!isByteLimit(key)) return format.number(n, { maximumFractionDigits: 1 });
      const { value, unit } = splitBytes(n);
      return `${format.number(value)} ${unit}`;
    },
  };
}
