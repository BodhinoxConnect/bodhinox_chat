'use client';

/** The shop's popup windows: the welcome popup, the age check and the size guide. Their texts and pictures arrive ready to show. */
import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Check, Copy, Ruler } from 'lucide-react';
import { imageSrcSet } from '@/lib/commerce/shop-images';
import { popupOn, popupSeen, scrolledPart, USUAL_POPUP, type PopupRules } from './popup-rules';
import { RichText } from './rich-text';
import { ShopDialog } from './shop-dialog';
import { ShopLink } from './shop-link';
import css from './shop.module.css';

const PRIMARY = 'inline-flex min-h-12 items-center justify-center rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-6 py-2 font-semibold text-[var(--shop-on-primary)]';

/** A flag in the visitor's own browser. With storage blocked it lasts for the page. */
const memory = new Map<string, string>();
function readValue(where: 'localStorage' | 'sessionStorage', key: string): string | null {
  try { const kept = window[where].getItem(key); if (kept) return kept; } catch { /* blocked */ }
  return memory.get(key) ?? null;
}
const readFlag = (where: 'localStorage' | 'sessionStorage', key: string): boolean => !!readValue(where, key);
function writeFlag(where: 'localStorage' | 'sessionStorage', key: string, value = '1'): void {
  memory.set(key, value);
  try { window[where].setItem(key, value); } catch { /* blocked: memory only */ }
}
const never = () => () => undefined;

function Photo({ src, className }: { src: string; className: string }) {
  // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
  return <img src={src} srcSet={imageSrcSet(src)} sizes="(min-width: 480px) 416px, 100vw" alt="" className={className} />;
}

/** The picture over the words, or with `side` beside them on computers. */
function Halves({ side, photo, children }: { side: 'left' | 'right' | undefined; photo: ReactNode; children: ReactNode }) {
  return side
    ? <div className="@3xl:grid @3xl:grid-cols-2"><div className={`relative${side === 'right' ? ' @3xl:order-last' : ''}`}>{photo}</div>{children}</div>
    : <>{photo}{children}</>;
}

export interface WelcomeContent {
  image: string | null; heading: string | null; text: string | null; code: string | null;
  buttonLabel: string | null; buttonLink: string | null; delay: number;
  /** Left out: after `delay` seconds, on every page, once per visitor. */
  rules?: PopupRules;
  /** The picture beside the words on computers; left out, it is over them. On phones it always is. */
  side?: 'left' | 'right';
}

/**
 * Shown when, where and as often as its rules say, never on the cart, at checkout or in the account, and never over another window. The
 * code can be copied. The builder's preview shows it at once and remembers nothing.
 */
export function WelcomePopup({ handle, content, preview = false }: { handle: string; content: WelcomeContent; preview?: boolean }) {
  const t = useTranslations('ShopPublic');
  const id = useId();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const { delay, side } = content, { when, scrollPart, pages, often } = content.rules ?? USUAL_POPUP;
  // The window belongs to the frame, which stays while the pages change: Back or a link to a page where it may not show closes it for good.
  const path = usePathname();
  if (open && !popupOn(pages, path, `/s/${handle}`)) setOpen(false);
  useEffect(() => {
    if (preview) return;
    const key = `bodhinox-welcome:${handle}`, where = often === 'visit' ? 'sessionStorage' : 'localStorage';
    const seen = () => popupSeen(often, readValue(where, key), Date.now());
    /** Shows it unless something is in the way now; false when it is worth another try. */
    const show = (): boolean => {
      if (seen()) return true;
      if (!popupOn(pages, window.location.pathname, `/s/${handle}`) || document.querySelector('dialog[open]')) return false;
      writeFlag(where, key, String(Date.now()));
      setOpen(true);
      return true;
    };
    if (when === 'scroll') {
      const scroll = () => {
        const { scrollHeight, clientHeight } = document.documentElement;
        if (scrolledPart(window.scrollY, scrollHeight, clientHeight) >= scrollPart && show()) window.removeEventListener('scroll', scroll);
      };
      window.addEventListener('scroll', scroll, { passive: true });
      return () => window.removeEventListener('scroll', scroll);
    }
    // A finger does not leave the page, so there the seconds count.
    if (when === 'leave' && window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
      const root = document.documentElement;
      const leave = (e: MouseEvent) => { if (e.clientY <= 0 && show()) root.removeEventListener('mouseleave', leave); };
      root.addEventListener('mouseleave', leave);
      return () => root.removeEventListener('mouseleave', leave);
    }
    let timer = 0;
    const wait = () => { if (!show()) timer = window.setTimeout(wait, 3000); };
    timer = window.setTimeout(wait, delay * 1000);
    return () => window.clearTimeout(timer);
  }, [preview, handle, delay, when, scrollPart, pages, often]);
  const beside = !!content.image && !!side;
  const copy = async () => {
    if (preview || !content.code) return;
    try { await navigator.clipboard.writeText(content.code); setCopied(true); } catch { /* no clipboard: the code can be selected */ }
  };
  return (
    <ShopDialog name="welcome_popup" open={preview || open} onClose={() => setOpen(false)} title={id} closeLabel={t('close')} preview={preview} side={beside}>
      <Halves side={beside ? side : undefined} photo={content.image && <Photo src={content.image} className={beside ? 'aspect-[16/10] w-full object-cover @3xl:absolute @3xl:inset-0 @3xl:aspect-auto @3xl:h-full' : 'aspect-[16/10] w-full object-cover'} />}>
      <div className={`flex flex-col items-center gap-3 px-6 pb-7 text-center ${content.image ? 'pt-5' : 'pt-12'}${beside ? ' @3xl:min-h-96 @3xl:justify-center @3xl:pt-12' : ''}`}>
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
      </Halves>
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
