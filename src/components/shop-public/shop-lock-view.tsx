/** What the lock screen of a shop looks like, drawn for buyers (shop-lock.tsx) and on the builder's canvas. */
import type { CSSProperties, ReactNode } from 'react';
import { themeCssVars, type ResolvedShopTheme } from '@/lib/commerce/shop-templates';
import type { ScreenWords } from './screen-words';
import { ShopLink } from './shop-link';
import css from './shop.module.css';

/**
 * `heading` and `text` are what is said when the owner wrote none of their own. `lines`: the text keeps its line breaks.
 * `children`: the password box. Only a button to another site is drawn: every address of a locked shop leads back here.
 */
export function ShopLockView({ theme, name, logoUrl, heading, text, lines = false, own, children, preview = false }: {
  theme: ResolvedShopTheme; name: string; logoUrl: string | null; heading: string; text: string; lines?: boolean; own: ScreenWords | null; children?: ReactNode; preview?: boolean;
}) {
  const style = { ...themeCssVars(theme), fontFamily: 'var(--shop-font-body)' } as CSSProperties;
  const link = own?.button?.link.startsWith('https://') ? own.button : null;
  return (
    <div style={style} className={`@container grid ${preview ? 'min-h-[52rem]' : 'min-h-screen'} place-items-center bg-[var(--shop-bg)] px-4 text-[var(--shop-text)]`}>
      <main className={`flex w-full max-w-sm flex-col items-center gap-5 py-12 text-center${own ? ' [overflow-wrap:anywhere]' : ''}`}>
        {logoUrl
          // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
          ? <img src={logoUrl} alt={name} className="h-16 w-auto max-w-[220px] object-contain" />
          : <h1 className={`text-2xl font-semibold ${css.heading}`}>{name}</h1>}
        {/* eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL */}
        {own?.image && <img src={own.image} alt="" className="max-h-72 w-full rounded-[var(--shop-radius)] object-contain" />}
        <h2 className={`text-xl font-semibold ${css.heading}`}>{own?.heading ?? heading}</h2>
        <p className={lines ? 'whitespace-pre-line opacity-80' : 'opacity-80'}>{own?.text ?? text}</p>
        {children}
        {link && (
          <ShopLink link={link.link} base="" className="inline-flex min-h-11 items-center rounded-[var(--shop-button-radius)] border border-black/15 px-5 text-sm font-medium">{link.label}</ShopLink>
        )}
      </main>
    </div>
  );
}
