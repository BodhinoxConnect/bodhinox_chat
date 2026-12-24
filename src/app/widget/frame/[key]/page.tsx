// /widget/frame/<key>  the website chat frame (v1.2-w4), loaded by public/widget/v1.js in an iframe on
// the customer's site. While WEBCHAT_ENABLED is off, for a malformed key and for a widget that may not
// serve visitors it answers the normal 404 (before any database call when the switch is off). Who may
// frame it is decided in src/proxy.ts (frame-ancestors from the widget's allowed domains).
// v1.2-w6: the widget's language (fixed, or the visitor's Accept-Language) and look are chosen here, on
// the server, with whether the plan may hide the "Powered by" line; the client gets only the result.
// v1.5-j: the live frame (not the Settings preview) gets the AI's name and avatar address while WEBCHAT_AI_ENABLED and
// the widget's AI replies are on; null otherwise, and the frame renders exactly as before.
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { NextIntlClientProvider, type AbstractIntlMessages } from 'next-intl';
import { getTranslations } from 'next-intl/server';
import { WebchatFrame } from '@/components/webchat-frame/webchat-frame';
import { pickLocale, publicAppearance } from '@/lib/webchat/appearance';
import { webchatAiEnabled, webchatEnabled } from '@/lib/webchat/config';
import { isWidgetKey, POLL_CLOSED_MS, POLL_OPEN_MS, WEBCHAT_MAX_TEXT, widgetGate, type WidgetGate } from '@/lib/webchat/public-config';
import { widgetStrings, widgetTranslator } from '@/lib/webchat/widget-strings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ key: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

const visitorLocale = async (gate: WidgetGate) => pickLocale((await headers()).get('accept-language'), gate.appearance.language);

/** The title a screen reader reads for the chat, in the visitor's language; the app's own when nothing is served. */
export async function generateMetadata({ params }: Pick<Props, 'params'>): Promise<Metadata> {
  const gate = webchatEnabled() ? await widgetGate((await params).key) : null;
  const locale = gate && await visitorLocale(gate);
  const t = locale ? widgetTranslator(locale, await widgetStrings(locale)) : await getTranslations('WebchatWidget');
  return { title: { absolute: t('frameTitle') }, robots: { index: false, follow: false } };
}

export default async function WidgetFramePage({ params, searchParams }: Props) {
  if (!webchatEnabled()) notFound();
  const { key } = await params;
  if (!isWidgetKey(key)) notFound();
  const gate = await widgetGate(key);
  if (!gate) notFound();
  const { preview } = await searchParams;
  const locale = await visitorLocale(gate);
  const ai = preview !== '1' && webchatAiEnabled() && gate.aiReplies
    ? { name: gate.aiName, avatarUrl: gate.aiAvatar ? `/api/public/webchat/${key}/asset/${gate.aiAvatar}` : null } : null;
  return (
    <NextIntlClientProvider locale={locale} messages={{ WebchatWidget: await widgetStrings(locale) } as AbstractIntlMessages}>
      <WebchatFrame widgetKey={key} maxLength={WEBCHAT_MAX_TEXT} pollOpenMs={POLL_OPEN_MS} pollClosedMs={POLL_CLOSED_MS}
        away={gate.away} allowedDomains={gate.allowedDomains}
        prechat={gate.prechat} uploads={gate.visitorUploads} preview={preview === '1'} ai={ai}
        appearance={publicAppearance(gate.appearance, { key, unbranded: gate.unbranded, locale })} />
    </NextIntlClientProvider>
  );
}
