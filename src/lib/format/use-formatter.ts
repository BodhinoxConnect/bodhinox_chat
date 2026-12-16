'use client';

import { useMemo, useSyncExternalStore } from 'react';
import { createFormatter, useFormatter as useIntlFormatter, useTimeZone } from 'next-intl';

import { activeRegion, type RegionFormat } from './region';

const noSubscription = () => () => {};

type Formatter = ReturnType<typeof useIntlFormatter>;
const shared = new Map<string, Formatter>();

/** One formatter, with its Intl cache, per region and time zone: a thread has hundreds of bubbles. */
function regionFormatter(region: RegionFormat, timeZone: string | undefined): Formatter {
  const key = `${region}|${timeZone ?? ''}`;
  let formatter = shared.get(key);
  if (!formatter) shared.set(key, (formatter = createFormatter({ locale: region, timeZone })));
  return formatter;
}

/**
 * next-intl's useFormatter, with dates and numbers in the chosen region format (region.ts). Without a
 * region it returns next-intl's own formatter. Relative times and lists keep the interface language.
 * The server snapshot is null, so hydration matches the server's HTML and the region follows right after.
 */
export function useFormatter(): Formatter {
  const base = useIntlFormatter();
  const timeZone = useTimeZone();
  const region = useSyncExternalStore(noSubscription, activeRegion, () => null);
  return useMemo(
    () => (region ? { ...regionFormatter(region, timeZone), relativeTime: base.relativeTime, list: base.list } : base),
    [base, region, timeZone],
  );
}
