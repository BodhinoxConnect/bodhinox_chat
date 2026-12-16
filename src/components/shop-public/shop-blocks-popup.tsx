'use client';

import { useId, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { ShopDialog } from './shop-dialog';
import css from './shop.module.css';

/**
 * A link or button that opens a window, or a panel at the side, with words of the owner's (`children`). In the builder's preview a press on it
 * only selects the block, so a small line under it shows what is in the window, in place, where the words can be typed.
 */
export function PopupLink({ label, heading, drawer, preview = false, className, style, children }: {
  label: string; heading: string | null; drawer: boolean; preview?: boolean; className: string; style?: CSSProperties; children: ReactNode;
}) {
  const t = useTranslations('ShopPublic');
  const id = useId();
  const [open, setOpen] = useState(false);
  const inside = (
    <div className="flex flex-col gap-4 p-6 text-left text-base font-normal">
      <h2 id={id} data-field="heading" className={`pr-10 text-xl font-semibold ${css.heading}`}>{heading ?? label}</h2>
      {children}
    </div>
  );
  return (
    <>
      <button type="button" aria-haspopup="dialog" onClick={() => { if (!preview) setOpen(true); }} style={style} className={className}><span data-field="buttonLabel" className="min-w-0">{label}</span></button>
      {preview ? (
        <>
          <button type="button" data-preview-control aria-expanded={open} onClick={() => setOpen((on) => !on)} className="mt-1 min-h-11 text-xs underline underline-offset-4 opacity-70">{t(open ? 'popupLink.hide' : 'popupLink.show')}</button>
          {open && <div role="group" aria-labelledby={id} className="w-[min(26rem,100%)] rounded-[min(var(--shop-radius),24px)] bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-lg ring-1 ring-black/10">{inside}</div>}
        </>
      ) : <ShopDialog name="popup_link" open={open} onClose={() => setOpen(false)} title={id} closeLabel={t('close')} drawer={drawer} kept>{inside}</ShopDialog>}
    </>
  );
}
