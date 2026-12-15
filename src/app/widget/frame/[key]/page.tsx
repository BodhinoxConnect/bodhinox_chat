// /widget/frame/<key>  the website chat frame (v1.2-w4), loaded by public/widget/v1.js in an iframe on
// the customer's site. While WEBCHAT_ENABLED is off, for a malformed key and for a widget that may not
// serve visitors it answers the normal 404 (before any database call when the switch is off). Who may
// frame it is decided in src/proxy.ts (frame-ancestors from the widget's allowed domains).
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { WebchatFrame } from '@/components/webchat-frame/webchat-frame';
import { webchatEnabled } from '@/lib/webchat/config';
import { isWidgetKey, POLL_CLOSED_MS, POLL_OPEN_MS, WEBCHAT_MAX_TEXT, widgetGate } from '@/lib/webchat/public-config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ key: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('WebchatWidget');
  return { title: { absolute: t('frameTitle') }, robots: { index: false, follow: false } };
}

export default async function WidgetFramePage({ params, searchParams }: Props) {
  if (!webchatEnabled()) notFound();
  const { key } = await params;
  if (!isWidgetKey(key)) notFound();
  const gate = await widgetGate(key);
  if (!gate) notFound();
  const { preview } = await searchParams;
  return (
    <WebchatFrame widgetKey={key} maxLength={WEBCHAT_MAX_TEXT} pollOpenMs={POLL_OPEN_MS} pollClosedMs={POLL_CLOSED_MS}
      away={gate.away} allowedDomains={gate.allowedDomains}
      prechat={gate.prechat} uploads={gate.visitorUploads} preview={preview === '1'} />
  );
}
