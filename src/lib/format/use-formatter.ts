'use client';

import { useMemo, useSyncExternalStore } from 'react';
import { createFormatter, useFormatter as useIntlFormatter, useTimeZone } from 'next-intl';

import { activeRegion } from './region';

const noSubscription = () => () => {};

/**
 * next-intl's useFormatter, with dates and numbers in the chosen region format (region.ts). Without a
 * region it returns next-intl's own formatter. Relative times and lists keep the interface language.
 * The server snapshot is null, so hydration matches the server's HTML and the region follows right after.
 */
export function useFormatter(): ReturnType<typeof useIntlFormatter> {
  const base = useIntlFormatter();
  const timeZone = useTimeZone();
  const region = useSyncExternalStore(noSubscription, activeRegion, () => null);
  return useMemo(
    () => (region ? { ...createFormatter({ locale: region, timeZone }), relativeTime: base.relativeTime, list: base.list } : base),
    [base, region, timeZone],
  );
}
