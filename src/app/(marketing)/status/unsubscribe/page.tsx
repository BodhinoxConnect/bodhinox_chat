// /status/unsubscribe?t=<token> (v1.4-n): the page an emailed link opens. Opening it changes nothing (mail scanners open links): the
// button does.

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { StatusTokenForm } from '@/components/status/status-token-form';
import { statusPageMode } from '@/lib/status/config';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { robots: { index: false, follow: false }, referrer: 'no-referrer' };

export default async function StatusUnsubscribePage({ searchParams }: { searchParams: Promise<{ t?: string | string[] }> }) {
  if (statusPageMode() !== 'in_app') notFound();
  const { t: token } = await searchParams;
  const t = await getTranslations('StatusPage.unsubscribe');
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-4 px-4 py-20 text-center">
      <h1 className="text-2xl font-semibold tracking-tight">{t('title')}</h1>
      <p className="text-muted-foreground">{t('help')}</p>
      <StatusTokenForm action="unsubscribe" token={typeof token === 'string' ? token : ''} />
    </div>
  );
}
