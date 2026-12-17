'use client';

import { useFormatter } from 'next-intl';

/** v1.3-c: the date a monthly AI limit runs out at this pace; nothing without a forecast (creditRunway). */
export function RunOut({ at, text }: { at: string | null; text: (date: string) => string }) {
  const format = useFormatter();
  if (!at) return null;
  return <p className="text-[13px] text-amber-700 dark:text-amber-300">{text(format.dateTime(new Date(at), { day: 'numeric', month: 'short' }))}</p>;
}
