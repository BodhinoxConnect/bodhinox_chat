'use client';

import { NextIntlClientProvider, useLocale, useMessages } from 'next-intl';
import { useMemo, type ReactNode } from 'react';
import { useStoreApp } from '@/components/pwa/use-store-app';
import { withStoreAppWording } from '@/lib/pwa/store-app-wording';
import { registerBrowserMessages } from './browser-messages';

/**
 * Hands the provider's catalogue to code outside React (see browser-messages.ts). It registers
 * while rendering, before its children render, so a child's first translate call already sees it.
 * Inside the Android app both get the wording without upgrade requests; everywhere else the
 * catalogue passes through unchanged.
 */
export function BrowserMessages({ children }: { children: ReactNode }) {
  const all = useMessages() as Record<string, unknown>;
  const locale = useLocale();
  const storeApp = useStoreApp();
  const messages = useMemo(() => (storeApp ? withStoreAppWording(all) : all), [all, storeApp]);
  registerBrowserMessages(messages);
  return <NextIntlClientProvider locale={locale} messages={messages}>{children}</NextIntlClientProvider>;
}
