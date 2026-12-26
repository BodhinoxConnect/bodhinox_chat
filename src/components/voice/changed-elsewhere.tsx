'use client';

// ca2-e: somebody else saved this list since it was read (409 changed_elsewhere), or our own save went through and its reply was lost.
// What was typed stays until the person presses the button, which reads the stored list.
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';

/** `onLoad` says whether the stored list is shown now. Then this goes, and the keyboard moves to the form around it. */
export function ChangedElsewhere({ id, busy, onLoad }: { id?: string; busy: boolean; onLoad: () => Promise<boolean> }) {
  const t = useTranslations('Voice.changed');
  return (
    <div role="alert" className="border-border flex flex-wrap items-center gap-3 rounded-xl border p-3.5" data-changed-elsewhere>
      <p className="min-w-0 flex-1 basis-48 text-sm">{t('text')}</p>
      <Button id={id} type="button" variant="outline" className="min-h-11 sm:min-h-9" aria-disabled={busy} data-changed-load
        onClick={async (event) => {
          if (busy) return;
          const form = event.currentTarget.closest('form');
          if (await onLoad()) form?.focus();
        }}>
        {t('load')}
      </Button>
    </div>
  );
}
