'use client';

/** The shop's popup windows: the welcome popup, the age check and the size guide. Their texts and pictures arrive ready to show. */
import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Copy, Ruler } from 'lucide-react';
import { imageSrcSet } from '@/lib/commerce/shop-images';
import { RichText } from './rich-text';
import { ShopDialog } from './shop-dialog';
import { ShopLink } from './shop-link';
import css from './shop.module.css';

const PRIMARY = 'inline-flex min-h-12 items-center justify-center rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-6 py-2 font-semibold text-[var(--shop-on-primary)]';

/** A flag in the visitor's own browser. With storage blocked it lasts for the page. */
const memory = new Set<string>();
function readFlag(where: 'localStorage' | 'sessionStorage', key: string): boolean {
  try { if (window[where].getItem(key)) return true; } catch { /* blocked */ }
  return memory.has(key);
}
function writeFlag(where: 'localStorage' | 'sessionStorage', key: string): void {
  memory.add(key);
  try { window[where].setItem(key, '1'); } catch { /* blocked: memory only */ }
}
const never = () => () => undefined;

function Photo({ src, className }: { src: string; className: string }) {
  // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
  return <img src={src} srcSet={imageSrcSet(src)} sizes="(min-width: 480px) 416px, 100vw" alt="" className={className} />;
}

export interface WelcomeContent {
  image: string | null; heading: string | null; text: string | null; code: string | null;
  buttonLabel: string | null; buttonLink: string | null; delay: number;
}

/**
 * Shown once per visitor, `delay` seconds after they arrive, never on the cart or checkout and never over another window. The
 * code can be copied. The builder's preview shows it at once and remembers nothing.
 */
export function WelcomePopup({ handle, content, preview = false }: { handle: string; content: WelcomeContent; preview?: boolean }) {
  const t = useTranslations('ShopPublic');
  const id = useId();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const { delay } = content;
  useEffect(() => {
    if (preview) return;
    const key = `bodhinox-welcome:${handle}`;
    let timer = 0;
    const show = () => {
      if (readFlag('localStorage', key)) return;
      if (/\/(cart|checkout)(\/|$)/.test(window.location.pathname) || document.querySelector('dialog[open]')) { timer = window.setTimeout(show, 3000); return; }
      writeFlag('localStorage', key);
      setOpen(true);
    };
    timer = window.setTimeout(show, delay * 1000);
    return () => window.clearTimeout(timer);
  }, [preview, handle, delay]);
  const copy = async () => {
    if (preview || !content.code) return;
    try { await navigator.clipboard.writeText(content.code); setCopied(true); } catch { /* no clipboard: the code can be selected */ }
  };
  return (
    <ShopDialog name="welcome_popup" open={preview || open} onClose={() => setOpen(false)} title={id} closeLabel={t('close')} preview={preview}>
      {content.image && <Photo src={content.image} className="aspect-[16/10] w-full object-cover" />}
      <div className={`flex flex-col items-center gap-3 px-6 pb-7 text-center ${content.image ? 'pt-5' : 'pt-12'}`}>
        <h2 id={id} className={`text-2xl font-semibold ${css.heading}`}>{content.heading ?? t('popup.heading')}</h2>
        {content.text && <p className="opacity-80">{content.text}</p>}
        {content.code && (
          <div className="flex w-full flex-wrap items-center justify-center gap-2 rounded-[min(var(--shop-radius),16px)] border border-dashed border-current/40 p-2">
            <span className="min-w-0 flex-1 select-all break-all px-2 text-lg font-semibold tracking-wider">{content.code}</span>
            <button type="button" onClick={() => void copy()} className="inline-flex h-11 items-center gap-2 rounded-[var(--shop-button-radius)] border border-current px-4 text-sm font-semibold">
              {copied ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}<span aria-live="polite">{t(copied ? 'popup.copied' : 'popup.copy')}</span>
            </button>
          </div>
        )}
        {content.buttonLabel && <ShopLink link={content.buttonLink ?? '/all'} base={`/s/${handle}`} className={`mt-1 w-full ${PRIMARY}`}>{content.buttonLabel}</ShopLink>}
      </div>
    </ShopDialog>
  );
}

/** Asked once per visit (kept for the browser session). Only the buttons answer it; "No" keeps the shop covered. */
export function AgeCheck({ handle, minAge, heading, text, preview = false }: {
  handle: string; minAge: number; heading: string | null; text: string | null; preview?: boolean;
}) {
  const t = useTranslations('ShopPublic');
  const id = useId();
  const key = `bodhinox-age:${handle}:${minAge}`;
  const confirmed = useSyncExternalStore(never, () => readFlag('sessionStorage', key), () => true);
  const [passed, setPassed] = useState(false);
  const [refused, setRefused] = useState(false);
  const pass = () => { if (preview) return; writeFlag('sessionStorage', key); setPassed(true); };
  return (
    <ShopDialog name="age_check" strict open={preview || (!confirmed && !passed)} onClose={() => undefined} title={id} closeLabel={t('close')} preview={preview}>
      <div className="flex flex-col items-center gap-4 px-6 py-8 text-center">
        <p aria-hidden className="grid size-16 place-items-center rounded-full border-2 border-current text-xl font-bold">{minAge}+</p>
        <h2 id={id} className={`text-2xl font-semibold ${css.heading}`}>{heading ?? t('age.heading', { age: minAge })}</h2>
        <p className="opacity-80">{text ?? t('age.text')}</p>
        <div className="flex w-full flex-col gap-2">
          <button type="button" onClick={pass} className={PRIMARY}>{t('age.yes', { age: minAge })}</button>
          <button type="button" onClick={() => { if (!preview) setRefused(true); }} className="min-h-12 rounded-[var(--shop-button-radius)] border border-current px-6 py-2 font-semibold">{t('age.no')}</button>
        </div>
        <p role="alert" className="text-sm font-medium empty:hidden">{refused ? t('age.refused', { age: minAge }) : null}</p>
      </div>
    </ShopDialog>
  );
}

export interface SizeGuideContent { buttonLabel: string | null; heading: string | null; text: string | null; image: string | null }

/** The product page's "Size guide" button and its window. In the builder's preview the button does nothing; `windowOnly` is the window the builder has open. */
export function SizeGuide({ handle, content, preview = false, windowOnly = false }: { handle: string; content: SizeGuideContent; preview?: boolean; windowOnly?: boolean }) {
  const t = useTranslations('ShopPublic');
  const id = useId();
  const [open, setOpen] = useState(false);
  const label = content.buttonLabel ?? t('sizeGuide');
  return (
    <>
      {!windowOnly && (
        <button type="button" aria-haspopup="dialog" data-module="size_guide" onClick={() => { if (!preview) setOpen(true); }} className="inline-flex min-h-11 items-center gap-2 self-start text-sm font-medium underline underline-offset-4">
          <Ruler className="size-4" aria-hidden /><span>{label}</span>
        </button>
      )}
      <ShopDialog name="size_guide" open={windowOnly || open} onClose={() => setOpen(false)} title={id} closeLabel={t('close')} preview={windowOnly}>
        <div className="flex flex-col gap-4 p-6">
          <h2 id={id} className={`pr-10 text-xl font-semibold ${css.heading}`}>{content.heading ?? label}</h2>
          {content.text && <RichText text={content.text} base={`/s/${handle}`} className="text-sm leading-relaxed" />}
          {content.image && <Photo src={content.image} className="w-full rounded-[min(var(--shop-radius),16px)]" />}
        </div>
      </ShopDialog>
    </>
  );
}
