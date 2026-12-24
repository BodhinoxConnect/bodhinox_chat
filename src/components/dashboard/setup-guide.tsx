'use client';

// Opens a help article (the same ones Khaga Support searches) beside Home, so a
// step's guide can be read without leaving the page.

import { lazy, Suspense, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { PageLoading } from '@/components/ui/page-loading';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { setSupport } from '@/components/support/support-store';

const ArticleView = lazy(() => import('@/components/support/support-thread').then((m) => ({ default: m.ArticleView })));

/** Help article ids (src/lib/support/help-articles.json). */
export const GUIDES = {
  whatsapp: 'user-guide/connect-the-official-whatsapp-cloud-api',
  contacts: 'user-guide/set-up-contacts-team-and-a-sales-pipeline',
  templates: 'user-guide/templates-and-broadcasts',
  automation: 'user-guide/create-an-automation',
  instagram: 'user-guide/instagram',
} as const;

export function SetupGuideButton({ guide, className, children }: { guide: keyof typeof GUIDES; className?: string; children: ReactNode }) {
  const t = useTranslations('Dashboard.onboarding');
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className={className}>{children}</button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" size="md" showCloseButton={false} className="gap-0 p-0">
          <SheetTitle className="sr-only">{t('guide')}</SheetTitle>
          {open && (
            <Suspense fallback={<PageLoading rows={6} />}>
              <ArticleView id={GUIDES[guide]} onBack={() => setOpen(false)} onClose={() => setOpen(false)}
                onAsk={() => { setOpen(false); setSupport({ open: true }); }} />
            </Suspense>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}
