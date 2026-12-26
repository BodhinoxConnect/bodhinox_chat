import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { SmsStopForm } from '@/components/sms/stop-form';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('SmsStop');
  return { title: { absolute: t('title') }, description: null, robots: { index: false, follow: false }, referrer: 'no-referrer' };
}

/**
 * The page a promotional SMS links to (v2.3-b). Opening it changes nothing and looks nothing up (phones open links for previews); the button
 * does. It is the same for every code, also an unknown one, so it names neither the person nor the business.
 */
export default async function SmsStopPage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const t = await getTranslations('SmsStop');
  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col items-center justify-center gap-4 px-4 text-center">
      <h1 className="text-xl font-semibold">{t('title')}</h1>
      <p className="text-muted-foreground">{t('help')}</p>
      <SmsStopForm code={code} />
    </main>
  );
}
