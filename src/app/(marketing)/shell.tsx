// The chrome of the public pages (Phase 14): landing (src/app/page.tsx), pricing,
// help, privacy, terms, data deletion and contact. Static and localized; no tenant data is read.

import type { ReactNode } from 'react';
import Link from 'next/link';
import { MessageSquare } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { statusPageHref } from '@/lib/status/config';

/** The acceptable use policy lives on the marketing website; the app has no page of its own.
 * That website shows prices, so the link is hidden in the Android app (src/lib/pwa/store-app.ts). */
const ACCEPTABLE_USE_URL = 'https://www.bodhinoxconnect.in/acceptable-use';

export async function MarketingShell({ children }: { children: ReactNode }) {
  const t = await getTranslations('Marketing.nav');
  // v1.4-n: null while STATUS_PAGE_ENABLED is off.
  const status = statusPageHref();
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="border-b border-border">
        <nav className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
          <Link href="/" className="flex items-center gap-2 font-semibold">
            <span className="flex size-8 items-center justify-center rounded-lg bg-primary/10">
              <MessageSquare className="size-4 text-primary" />
            </span>
            Bodhinox Connect
          </Link>
          <div className="flex flex-1 items-center gap-5 text-sm text-muted-foreground">
            <Link href="/pricing" className="hover:text-foreground">{t('pricing')}</Link>
            <Link href="/help" className="hover:text-foreground">{t('help')}</Link>
          </div>
          <div className="flex items-center gap-3 text-sm">
            <Link href="/login" className="text-muted-foreground hover:text-foreground">{t('signIn')}</Link>
            <Link href="/signup" className="rounded-lg bg-primary px-3 py-1.5 font-medium text-primary-foreground hover:bg-primary/90">
              {t('getStarted')}
            </Link>
          </div>
        </nav>
      </header>
      <main className="flex-1">{children}</main>
      <footer className="border-t border-border">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-6 text-sm text-muted-foreground">
          <span>© Bodhinox Connect</span>
          <Link href="/pricing" className="hover:text-foreground">{t('pricing')}</Link>
          <Link href="/help" className="hover:text-foreground">{t('help')}</Link>
          <Link href="/privacy" className="hover:text-foreground">{t('privacy')}</Link>
          <Link href="/terms" className="hover:text-foreground">{t('terms')}</Link>
          <a href={ACCEPTABLE_USE_URL} data-store-hide="" className="hover:text-foreground">{t('acceptableUse')}</a>
          <Link href="/data-deletion" className="hover:text-foreground">{t('dataDeletion')}</Link>
          <Link href="/contact" className="hover:text-foreground">{t('contact')}</Link>
          {status && <a href={status} className="hover:text-foreground">{t('status')}</a>}
        </div>
      </footer>
    </div>
  );
}
