'use client';

import { useTranslations } from 'next-intl';

import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';

/** The three taps that put the app on an iPhone or iPad home screen. */
export function IosInstallSteps() {
  const t = useTranslations('Pwa');
  return (
    <div className="space-y-4 px-4 pb-6">
      <ol className="space-y-3">
        {[t('iosStep1'), t('iosStep2'), t('iosStep3')].map((step, index) => (
          <li key={index} className="flex items-start gap-3 text-sm">
            <span aria-hidden className="bg-muted text-foreground flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold">
              {index + 1}
            </span>
            <span className="pt-0.5">{step}</span>
          </li>
        ))}
      </ol>
      <p className="text-muted-foreground text-xs">{t('iosNote')}</p>
    </div>
  );
}

/** iPhone and iPad have no install prompt, so this sheet shows the steps instead. */
export function IosInstallSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('Pwa');
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom">
        <SheetHeader>
          <SheetTitle>{t('iosTitle')}</SheetTitle>
        </SheetHeader>
        <IosInstallSteps />
      </SheetContent>
    </Sheet>
  );
}
