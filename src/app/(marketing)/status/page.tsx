// /status (v1.4-n): the public status page. Off: 404. With an outside page configured: a redirect to it. Served from a 15-second
// copy in memory (src/lib/status/public.ts), so its traffic does not reach the database.

import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { StatusView } from '@/components/status/status-view';
import { emailConnected } from '@/lib/commerce/email-send';
import { statusPageHref, statusPageMode } from '@/lib/status/config';
import { healthHint, loadPublicStatus } from '@/lib/status/public';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  if (statusPageMode() !== 'in_app') return {};
  const t = await getTranslations('StatusPage');
  return { title: t('title') };
}

export default async function StatusPage() {
  const mode = statusPageMode();
  if (mode === 'off') notFound();
  if (mode === 'external') redirect(statusPageHref()!);
  const [status, slow] = await Promise.all([loadPublicStatus(), healthHint()]);
  return <StatusView status={status} slow={slow === true} canSubscribe={emailConnected()} />;
}
