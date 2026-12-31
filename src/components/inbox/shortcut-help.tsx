'use client';

// The window of the keyboard shortcuts (A03, 205): the switch, and what each key does.
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import type { InboxLayoutState } from './use-inbox-layout';
import { SHORTCUT_KEYS } from './use-inbox-shortcuts';

export function ShortcutHelp({ open, onOpenChange, layout }: { open: boolean; onOpenChange: (open: boolean) => void; layout: InboxLayoutState }) {
  const t = useTranslations('FindTools.shortcuts');
  const { refresh } = layout;
  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-shortcut-help className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <ShortcutList layout={layout} />
      </DialogContent>
    </Dialog>
  );
}

export function ShortcutList({ layout }: { layout: Pick<InboxLayoutState, 'shortcuts' | 'save'> }) {
  const t = useTranslations('FindTools.shortcuts');
  const tArrange = useTranslations('FindTools.arrange');
  // What was just chosen shows at once, and goes back when it could not be saved.
  const [asked, setAsked] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const change = async (next: boolean) => {
    setAsked(next);
    setFailed(false);
    setFailed(!(await layout.save({ shortcuts: next })));
    setAsked(null);
  };
  return (
    <div className="space-y-4">
      <div className="border-border flex min-h-11 items-center gap-3 rounded-xl border px-3">
        <span id="inbox-shortcuts-on" className="min-w-0 flex-1 text-sm">{t('use')}</span>
        <Switch aria-labelledby="inbox-shortcuts-on" data-shortcuts-switch checked={asked ?? layout.shortcuts} disabled={asked !== null} onCheckedChange={(next) => void change(next)} />
      </div>
      {failed && <p role="alert" className="text-destructive text-sm">{tArrange('failed')}</p>}
      <dl className="border-border divide-border divide-y overflow-hidden rounded-xl border">
        {SHORTCUT_KEYS.map(({ key, action }) => (
          <div key={key} className="flex min-h-10 items-center gap-3 px-3 py-1.5">
            <dt className="order-last"><kbd dir="ltr" className="border-border bg-muted inline-grid h-6 min-w-6 place-items-center rounded-md border px-1.5 font-sans text-xs font-medium">{key.toUpperCase()}</kbd></dt>
            <dd className="min-w-0 flex-1 text-sm">{t(`keys.${action}`)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
